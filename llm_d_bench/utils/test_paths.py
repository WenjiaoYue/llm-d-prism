"""Tests for shared filesystem path helpers."""

from pathlib import Path

from llm_d_bench.utils.paths import prism_temp_root


def test_prism_temp_root_defaults_under_user_cache_directory():
    root = prism_temp_root("prism-baseline-vllm")

    assert root == Path("~/.cache/llm-d-bench/tmp/prism-baseline-vllm").expanduser()


def test_prism_temp_root_accepts_multiple_path_parts():
    root = prism_temp_root("prism-helm-kustomize", "baseline-vllm")

    assert root == Path("~/.cache/llm-d-bench/tmp/prism-helm-kustomize/baseline-vllm").expanduser()


def test_prism_temp_root_honors_override_env_var(monkeypatch, tmp_path):
    monkeypatch.setenv("PRISM_SCRATCH_DIR", str(tmp_path / "custom-scratch"))

    root = prism_temp_root("prism-baseline-vllm")

    assert root == tmp_path / "custom-scratch" / "prism-baseline-vllm"
