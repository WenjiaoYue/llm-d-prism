"""Resolution of the llm-d repository checkout used by the monitoring service.

The monitoring stack is managed by the upstream llm-d installer and dashboards,
which Prism does not vendor. Prism resolves them from, in order:

1. The calling cluster's own pinned checkout -- ``llmDRepoPath`` on its cluster
   record, populated by the Create Cluster wizard / Edit cluster's "llm-d
   versions" step (see ``llm_d_bench.cluster.repo_downloads``). This ensures
   the monitoring installer always runs against the exact llm-d version the
   operator chose for that cluster, not some unrelated global checkout.
2. ``LLM_D_REPO_ROOT`` (an explicit, version-controlled checkout), for
   callers with no ``cluster_id`` (e.g. tests) or whose cluster has not
   downloaded a pinned checkout yet.
3. A cached clone under ``~/.llm-d-bench/llm-d`` if one already exists.
4. A fresh, shallow clone of the upstream ``main`` branch (downloaded lazily).

The download is performed once, memoized, and off the event loop so it does not
block concurrent API requests.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from llm_d_bench.utils.shell import run_sync, which

_LLM_D_REPO_URL = "https://github.com/llm-d/llm-d"
_INSTALLER_RELATIVE = "guides/recipes/observability/install-prometheus-grafana.sh"

_CACHE_ROOT_ENV = "LLM_D_REPO_CACHE_ROOT"
_DEFAULT_CACHE_ROOT = "~/.llm-d-bench"

# Seconds to wait before retrying a failed download.
_RETRY_INTERVAL_SECONDS = 60.0
_CLONE_TIMEOUT_SECONDS = 180

_UNSET = object()

_resolved: object = _UNSET  # cached `Path | None` once resolution settles
_failed_at: float = 0.0
_lock = asyncio.Lock()


def cache_root() -> Path:
    """Cache directory root; the repo is cloned into ``<root>/llm-d``."""
    return Path(os.environ.get(_CACHE_ROOT_ENV, _DEFAULT_CACHE_ROOT)).expanduser().resolve()


def cached_repo_dir() -> Path:
    return cache_root() / "llm-d"


def _repo_root_from_env() -> Path | None:
    value = os.getenv("LLM_D_REPO_ROOT")
    if not value:
        return None
    return Path(value).expanduser().resolve()


def _repo_root_from_cluster(cluster_id: str | None) -> Path | None:
    """The cluster's own pinned llm-d checkout, if it has downloaded one.

    Imported lazily to avoid a circular import: ``llm_d_bench.cluster``'s
    package __init__ pulls in ``cluster/service.py``, which imports from
    ``llm_d_bench.monitoring.cluster_stack`` (this module's parent package)
    at module load time -- importing ``llm_d_bench.cluster.registry`` at the
    top of this file would re-enter ``llm_d_bench.cluster``'s __init__ while
    it's still mid-import.
    """
    if not cluster_id:
        return None
    from llm_d_bench.cluster.registry import get_cluster

    cluster = get_cluster(cluster_id)
    if cluster is None or not cluster.llm_d_repo_path:
        return None
    path = Path(cluster.llm_d_repo_path).expanduser().resolve()
    return path if _is_repo(path) else None


def _is_repo(path: Path) -> bool:
    return (path / _INSTALLER_RELATIVE).is_file()


def _clone_with_git(dest: Path) -> bool:
    if which("git") is None:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest, ignore_errors=True)
    try:
        result = run_sync(
            ["git", "clone", "--quiet", "--depth", "1", "--branch", "main", _LLM_D_REPO_URL, str(dest)],
            timeout=_CLONE_TIMEOUT_SECONDS,
        )
    except (OSError, TimeoutError):
        shutil.rmtree(dest, ignore_errors=True)
        return False
    if result.returncode != 0 or not _is_repo(dest):
        shutil.rmtree(dest, ignore_errors=True)
        return False
    return True


def _download_tarball(dest: Path) -> bool:
    """Fallback for environments without git."""
    url = f"{_LLM_D_REPO_URL}/archive/refs/heads/main.tar.gz"
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=".llm-d-repo-", dir=dest.parent))
    archive = tmp / "main.tar.gz"
    try:
        try:
            with urllib.request.urlopen(url, timeout=_CLONE_TIMEOUT_SECONDS) as response, archive.open(
                "wb"
            ) as out:
                shutil.copyfileobj(response, out)
        except (OSError, urllib.error.URLError):
            return False
        try:
            with tarfile.open(archive, "r:gz") as tar:
                tar.extractall(tmp, filter="data")
        except (tarfile.TarError, OSError):
            return False
        extracted = next(tmp.glob("llm-d-*"), None)
        if extracted is None or not extracted.is_dir():
            return False
        if dest.exists():
            shutil.rmtree(dest, ignore_errors=True)
        extracted.rename(dest)
        return _is_repo(dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def _download(dest: Path) -> bool:
    return _clone_with_git(dest) or _download_tarball(dest)


async def repo_root(cluster_id: str | None = None) -> Path | None:
    """Resolve the llm-d repository root, downloading the main branch if needed.

    A ``cluster_id`` whose cluster has already downloaded a pinned llm-d
    checkout (via the Create Cluster wizard / Edit cluster's "llm-d versions"
    step) always wins, so the monitoring installer runs against that exact
    version. Otherwise ``LLM_D_REPO_ROOT`` wins; then a cached clone is
    reused; a missing clone triggers a one-time shallow download of ``main``.
    Failures are retried at most every ``_RETRY_INTERVAL_SECONDS``.
    """
    cluster_root = _repo_root_from_cluster(cluster_id)
    if cluster_root is not None:
        return cluster_root

    env_root = _repo_root_from_env()
    if env_root is not None:
        return env_root

    dest = cached_repo_dir()
    if _is_repo(dest):
        return dest

    global _resolved, _failed_at
    now = time.monotonic()
    if _resolved is not _UNSET:
        if _resolved is not None:
            return _resolved
        if _failed_at and now - _failed_at < _RETRY_INTERVAL_SECONDS:
            return None

    async with _lock:
        if _is_repo(dest):
            return dest
        if _resolved is not _UNSET:
            if _resolved is not None:
                return _resolved
            if _failed_at and time.monotonic() - _failed_at < _RETRY_INTERVAL_SECONDS:
                return None

        ok = await asyncio.to_thread(_download, dest)
        if ok:
            _resolved = dest
            _failed_at = 0.0
        else:
            _resolved = None
            _failed_at = time.monotonic()
        return _resolved
