"""Resolve Evaluation source trees and discover their llm-d Guides."""

from __future__ import annotations

import hashlib
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlparse

from llm_d_bench.evaluate.models import SourceSpec

_GUIDE_VARIANTS = {
    "optimized-baseline": [],
    "pd-disaggregation": ["vllm", "vllm-rdma"],
    "tiered-prefix-cache": ["base", "native/cpu/base"],
}


def resolve_source(source: SourceSpec) -> Path:
    location = source.location.strip()
    if location.startswith(("https://github.com/", "http://github.com/")):
        parsed = urlparse(location)
        if parsed.hostname != "github.com" or not re.fullmatch(r"/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?/?", parsed.path):
            raise ValueError("source must be a GitHub repository URL")
        requested_branch = source.branch.strip()
        if requested_branch and (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*", requested_branch) or ".." in requested_branch):
            raise ValueError("source branch is invalid")
        digest = hashlib.sha256(f"{location}@{requested_branch or 'default'}".encode()).hexdigest()[:16]
        checkout = Path(tempfile.gettempdir()) / "prism-sources" / digest
        checkout.parent.mkdir(parents=True, exist_ok=True)
        if (checkout / ".git").is_dir():
            _git(checkout, "fetch", "origin", "--prune")
        elif checkout.exists():
            raise ValueError("source cache path is not a Git repository")
        else:
            _git(checkout.parent, "clone", location, str(checkout))
        remote_ref = _remote_checkout_ref(checkout, requested_branch)
        _git(checkout, "checkout", "--force", "--detach", remote_ref)
        return checkout.resolve()
    local = Path(location).expanduser().resolve()
    if not local.is_dir():
        raise ValueError("local source directory does not exist")
    requested_branch = source.branch.strip()
    if not requested_branch:
        return local
    if not (local / ".git").exists():
        raise ValueError("source branch requires a local Git repository")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*", requested_branch) or ".." in requested_branch:
        raise ValueError("source branch is invalid")
    commit = _local_checkout_commit(local, requested_branch)
    digest = hashlib.sha256(f"{local}@{commit}".encode()).hexdigest()[:16]
    checkout = Path(tempfile.gettempdir()) / "prism-sources" / digest
    if not checkout.exists():
        _git(local, "worktree", "add", "--detach", str(checkout), commit)
    return checkout.resolve()


def discover_guides(root: Path) -> list[dict]:
    guides_root = root / "guides"
    if not guides_root.is_dir() and (root / "llm-d/guides").is_dir():
        guides_root = root / "llm-d/guides"
    if not guides_root.is_dir():
        raise ValueError("source does not contain a guides directory")
    return [
        {
            "id": item.name,
            "path": str(item),
            "supported": item.name in _GUIDE_VARIANTS,
            "supports_pd": item.name == "pd-disaggregation",
            "variants": _GUIDE_VARIANTS.get(item.name, []),
        }
        for item in sorted(guides_root.iterdir())
        if item.is_dir() and not item.name.startswith(".")
    ]


def _git(cwd: Path, *arguments: str) -> None:
    result = subprocess.run(["git", *arguments], cwd=cwd, capture_output=True, text=True, check=False)
    if result.returncode:
        raise ValueError((result.stderr or result.stdout or "Git operation failed").strip())


def _git_output(cwd: Path, *arguments: str) -> str:
    result = subprocess.run(["git", *arguments], cwd=cwd, capture_output=True, text=True, check=False)
    if result.returncode:
        raise ValueError((result.stderr or result.stdout or "Git operation failed").strip())
    return result.stdout.strip()


def _remote_checkout_ref(checkout: Path, requested_branch: str) -> str:
    if requested_branch:
        remote_ref = f"refs/remotes/origin/{requested_branch}"
        try:
            _git_output(checkout, "rev-parse", "--verify", remote_ref)
        except ValueError as error:
            default_ref = _remote_checkout_ref(checkout, "")
            default_branch = default_ref.removeprefix("refs/remotes/origin/")
            raise ValueError(
                f"source branch '{requested_branch}' was not found; repository default branch is '{default_branch}'"
            ) from error
        return remote_ref
    try:
        return _git_output(checkout, "symbolic-ref", "refs/remotes/origin/HEAD")
    except ValueError as error:
        raise ValueError("repository default branch could not be determined; specify a branch") from error


def _local_checkout_commit(repository: Path, requested_branch: str) -> str:
    for reference in (f"refs/heads/{requested_branch}", f"refs/remotes/origin/{requested_branch}"):
        try:
            return _git_output(repository, "rev-parse", "--verify", f"{reference}^{{commit}}")
        except ValueError:
            continue
    try:
        default_ref = _git_output(repository, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
        default_branch = default_ref.removeprefix("origin/")
    except ValueError:
        default_branch = _git_output(repository, "branch", "--show-current") or "current branch"
    raise ValueError(
        f"source branch '{requested_branch}' was not found; repository default branch is '{default_branch}'"
    )