"""Tests for llm-d repository checkout resolution."""

from __future__ import annotations

from pathlib import Path

import pytest

from llm_d_bench.monitoring.cluster_stack import repo


@pytest.fixture(autouse=True)
def _reset_repo_state(monkeypatch: pytest.MonkeyPatch):
    repo._resolved = repo._UNSET
    repo._failed_at = 0.0
    monkeypatch.delenv("LLM_D_REPO_ROOT", raising=False)
    yield


def _write_repo(root: Path) -> None:
    installer = root / "guides/recipes/observability/install-prometheus-grafana.sh"
    installer.parent.mkdir(parents=True, exist_ok=True)
    installer.write_text("#!/bin/sh\n", encoding="utf-8")


@pytest.mark.asyncio
async def test_repo_root_prefers_env_var(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    checkout = tmp_path / "checkout"
    _write_repo(checkout)
    monkeypatch.setenv("LLM_D_REPO_ROOT", str(checkout))

    assert await repo.repo_root() == checkout.resolve()


@pytest.mark.asyncio
async def test_repo_root_reuses_cached_clone(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cache = tmp_path / "cache"
    monkeypatch.setenv("LLM_D_REPO_CACHE_ROOT", str(cache))
    _write_repo(repo.cached_repo_dir())

    async def fail_download(_dest: Path) -> bool:
        raise AssertionError("download must not run when a cached clone exists")

    monkeypatch.setattr(repo, "_download", fail_download)
    assert await repo.repo_root() == repo.cached_repo_dir()


@pytest.mark.asyncio
async def test_repo_root_downloads_when_missing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("LLM_D_REPO_CACHE_ROOT", str(tmp_path))
    calls: list[Path] = []

    def fake_download(dest: Path) -> bool:
        calls.append(dest)
        _write_repo(dest)
        return True

    monkeypatch.setattr(repo, "_download", fake_download)
    assert await repo.repo_root() == repo.cached_repo_dir()
    assert calls == [repo.cached_repo_dir()]

    # Second call is memoized and must not re-download.
    assert await repo.repo_root() == repo.cached_repo_dir()
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_repo_root_returns_none_on_download_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("LLM_D_REPO_CACHE_ROOT", str(tmp_path))
    monkeypatch.setattr(repo, "_download", lambda _dest: False)
    assert await repo.repo_root() is None
