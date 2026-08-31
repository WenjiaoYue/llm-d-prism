"""Tests for configurable llm-d-benchmark sources."""

import importlib
import json
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from llm_d_bench.evaluate.models import BenchmarkSource
from llm_d_bench.evaluate.router import (
    _execution_accelerator_profile,
    _managed_benchmark_root,
    _prepare_benchmark_storage,
)

evaluate_router = importlib.import_module("llm_d_bench.evaluate.router")


def test_benchmark_source_accepts_https_repository_and_version():
    source = BenchmarkSource(
        repository="https://github.com/llm-d/llm-d-benchmark.git",
        revision="v1.2.3",
    )
    assert source.revision == "v1.2.3"


def test_benchmark_source_rejects_credentials_and_unsafe_revision():
    with pytest.raises(ValidationError):
        BenchmarkSource(repository="https://token@example.com/repo.git", revision="main")
    with pytest.raises(ValidationError):
        BenchmarkSource(repository="https://example.com/repo.git", revision="--upload-pack=bad")


def test_managed_benchmark_cache_is_source_specific(monkeypatch, tmp_path):
    monkeypatch.setenv("LLM_D_BENCHMARK_CACHE_DIR", str(tmp_path))
    first = _managed_benchmark_root("https://example.com/a.git", "main")
    second = _managed_benchmark_root("https://example.com/a.git", "v2")
    assert first != second
    assert first.parent == second.parent == tmp_path / "llmdbenchmark"


def test_accelerator_profile_is_derived_from_deployment_manifest():
    execution = SimpleNamespace(configuration_artifacts=[SimpleNamespace(content=json.dumps({
        "officialGuide": {
            "renderedManifest": "deviceClassName: gpu.intel.com\nnetworkDeviceClassName: dra.net\n"
        }
    }))])

    assert _execution_accelerator_profile(execution) == "intel-xpu"
    assert _execution_accelerator_profile(execution, "custom.xpu.example") == "custom.xpu.example"


@pytest.mark.asyncio
async def test_benchmark_storage_uses_cluster_default(monkeypatch):
    async def fake_kubectl(_environment, *arguments, stdin=None):
        assert arguments == ("get", "storageclass", "-o", "json")
        assert stdin is None
        return {"items": [{"metadata": {"name": "shared", "annotations": {
            "storageclass.kubernetes.io/is-default-class": "true"
        }}}]}

    monkeypatch.setattr(evaluate_router, "_benchmark_kubectl_json", fake_kubectl)
    assert await _prepare_benchmark_storage("run", "namespace", {}, None) == ("shared", None)


@pytest.mark.asyncio
async def test_benchmark_storage_creates_prebound_target_node_volume(monkeypatch):
    calls = []

    async def fake_kubectl(_environment, *arguments, stdin=None):
        calls.append((arguments, stdin))
        return {"items": []} if arguments[0] == "get" else {}

    monkeypatch.setattr(evaluate_router, "_benchmark_kubectl_json", fake_kubectl)
    monkeypatch.setenv("PRISM_K8S_TARGET_NODE", "smc-18")

    storage_class, volume = await _prepare_benchmark_storage(
        "00000000-0000-4000-8000-000000000003", "deployment-namespace", {}, None
    )

    manifest = json.loads(calls[1][1])
    persistent_volume = manifest["items"][1]
    assert storage_class == "prism-benchmark-local"
    assert volume == "prism-benchmark-00000000-0000-4000-8000-000000000003"
    assert persistent_volume["spec"]["claimRef"] == {
        "namespace": "deployment-namespace", "name": "workload-pvc"
    }
    assert persistent_volume["spec"]["nodeAffinity"]["required"]["nodeSelectorTerms"][0][
        "matchExpressions"
    ][0]["values"] == ["smc-18"]