"""Tests for portable Deploy runtime path discovery."""

from pathlib import Path

import pytest
from pydantic import ValidationError

from llm_d_bench.configuration.models import ModelSecretConfiguration
from llm_d_bench.deploy.runtime.composition import RuntimeConfigurationError, RuntimeEnvironment


def _executable(directory: Path, name: str) -> Path:
    path = directory / name
    path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    path.chmod(0o755)
    return path


def _environment(tmp_path: Path) -> tuple[dict[str, str], Path]:
    root = tmp_path / "llm-d"
    (root / "guides").mkdir(parents=True)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    kubectl = _executable(bin_dir, "kubectl")
    _executable(bin_dir, "helm")
    _executable(bin_dir, "docker")
    return {
        "LLM_D_ROOT": str(root),
        "PATH": str(bin_dir),
        "LLM_D_BENCH_KUBECTL_PATH": "",
        "LLM_D_BENCH_HELM_PATH": "",
        "LLM_D_BENCH_DOCKER_PATH": "",
    }, kubectl


def test_runtime_discovers_executables_from_path(tmp_path: Path):
    environment, kubectl = _environment(tmp_path)

    runtime = RuntimeEnvironment.from_environment(environment)

    assert runtime is not None
    assert runtime.kubectl_path == kubectl
    assert runtime.helm_path == kubectl.with_name("helm")
    assert runtime.docker_path == kubectl.with_name("docker")


def test_runtime_rejects_relative_executable_override(tmp_path: Path):
    environment, _ = _environment(tmp_path)
    environment["LLM_D_BENCH_DOCKER_PATH"] = "bin/docker"

    with pytest.raises(RuntimeConfigurationError, match="executable absolute path"):
        RuntimeEnvironment.from_environment(environment)


def test_existing_model_secret_requires_namespace_and_name():
    with pytest.raises(ValidationError, match="sourceNamespace and sourceName"):
        ModelSecretConfiguration(mode="existing-secret")

    configured = ModelSecretConfiguration(
        mode="existing-secret", sourceNamespace="model-secrets", sourceName="huggingface"
    )
    assert configured.source_namespace == "model-secrets"
