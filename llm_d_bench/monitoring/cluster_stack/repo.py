"""Resolution of the llm-d repository checkout used by the monitoring service.

The monitoring stack is managed by the upstream llm-d installer and dashboards,
which Prism does not vendor. Prism resolves them from, in order:

1. ``LLM_D_REPO_ROOT`` (an explicit, version-controlled checkout).
2. A cached clone under ``~/.llm-d-bench/llm-d`` if one already exists.
3. A fresh, shallow clone of the upstream ``main`` branch (downloaded lazily).

The download is performed once, memoized, and off the event loop so it does not
block concurrent API requests.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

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


def _is_repo(path: Path) -> bool:
    return (path / _INSTALLER_RELATIVE).is_file()


def _clone_with_git(dest: Path) -> bool:
    if shutil.which("git") is None:
        return False
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        shutil.rmtree(dest, ignore_errors=True)
    try:
        result = subprocess.run(
            ["git", "clone", "--quiet", "--depth", "1", "--branch", "main", _LLM_D_REPO_URL, str(dest)],
            capture_output=True,
            text=True,
            timeout=_CLONE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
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


async def repo_root() -> Path | None:
    """Resolve the llm-d repository root, downloading the main branch if needed.

    ``LLM_D_REPO_ROOT`` always wins. Otherwise a cached clone is reused, and a
    missing clone triggers a one-time shallow download of ``main``. Failures are
    retried at most every ``_RETRY_INTERVAL_SECONDS``.
    """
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
