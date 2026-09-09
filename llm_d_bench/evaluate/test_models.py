"""Tests for configurable llm-d-benchmark sources."""

import importlib
import json
import os
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from llm_d_bench.evaluate.models import BenchmarkPlan, BenchmarkSource
from llm_d_bench.evaluate.router import (
    _cluster_benchmark_runtime,
    _execution_accelerator_profile,
    _harness_proxy_override,
    _install_helm_proxy_wrapper,
    _managed_benchmark_root,
    _prepare_benchmark_storage,
)

evaluate_router = importlib.import_module("llm_d_bench.evaluate.router")


def test_benchmark_plan_normalizes_multiple_baselines_and_legacy_alias():
    plan = BenchmarkPlan(
        id="candidate",
        configuration_artifact_id="00000000-0000-4000-8000-000000000001",
        baseline_types=["direct-vllm", "router-round-robin", "optimized-baseline"],
    )

    assert plan.baseline_types == ["direct-vllm", "router-neutral", "optimized-baseline"]
    assert plan.baseline_type == "direct-vllm"


def test_benchmark_plan_accepts_optimized_baseline_ablation_arms():
    plan = BenchmarkPlan(
        id="candidate",
        configuration_artifact_id="00000000-0000-4000-8000-000000000001",
        baseline_types=["kubernetes-service", "load-only", "affinity-only"],
    )
    assert plan.baseline_types == ["kubernetes-service", "load-only", "affinity-only"]


def test_benchmark_plan_disables_all_baselines_when_not_included():
    plan = BenchmarkPlan(
        id="candidate",
        configuration_artifact_id="00000000-0000-4000-8000-000000000001",
        include_baseline=False,
        baseline_types=["direct-vllm", "optimized-baseline"],
    )

    assert plan.baseline_types == []


def test_benchmark_plan_accepts_named_suite_scenarios_and_keeps_legacy_benchmark():
    plan = BenchmarkPlan(
        id="candidate",
        configuration_artifact_id="00000000-0000-4000-8000-000000000001",
        benchmark={"workload": "legacy.yaml"},
        scenarios=[{
            "id": "interactive",
            "name": "Interactive chat",
            "benchmark": {
                "matrix": [{"isl": 256, "osl": 128}],
                "concurrency_stages": [{"concurrency": 8, "num_requests": 100}],
            },
            "sla_targets": {"ttft_ms": 500, "tpot_ms": 50, "success_rate_min_percent": 99},
        }],
    )

    assert plan.benchmark.workload == "legacy.yaml"
    assert plan.scenarios[0].benchmark.matrix[0].isl == 256
    assert plan.scenarios[0].sla_targets.ttft_percentile == "p99"


def test_benchmark_plan_rejects_duplicate_suite_scenario_ids():
    with pytest.raises(ValidationError, match="scenario ids must be unique"):
        BenchmarkPlan(
            id="candidate",
            configuration_artifact_id="00000000-0000-4000-8000-000000000001",
            scenarios=[
                {"id": "same", "name": "First"},
                {"id": "same", "name": "Second"},
            ],
        )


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


def test_cluster_benchmark_runtime_uses_registered_checkout(monkeypatch, tmp_path):
    checkout = tmp_path / "llm-d-benchmark"
    checkout.mkdir()
    monkeypatch.setattr(
        evaluate_router,
        "require_active_session",
        lambda _session_id: SimpleNamespace(server_id="cluster-1"),
    )
    monkeypatch.setattr(
        evaluate_router.cluster_registry,
        "require_cluster",
        lambda cluster_id: SimpleNamespace(
            id=cluster_id,
            name="test-cluster",
            llm_d_benchmark_repo_path=str(checkout),
            llm_d_benchmark_ref="v0.4.0",
        ),
    )

    assert _cluster_benchmark_runtime("a" * 36) == {
        "resolved_repository": str(checkout),
        "ref": "v0.4.0",
        "resolved_from": "cluster-registry",
    }


def test_helm_proxy_wrapper_scopes_proxy_to_helm(monkeypatch, tmp_path):
    helm = tmp_path / "system-bin" / "helm"
    helm.parent.mkdir()
    helm.write_text("#!/bin/sh\n", encoding="utf-8")
    helm.chmod(0o700)
    environment = {"PATH": str(helm.parent)}

    _install_helm_proxy_wrapper(
        tmp_path / "output",
        environment,
        {"HTTPS_PROXY": "http://proxy.example:911", "NO_PROXY": "localhost"},
    )

    wrapper = tmp_path / "output" / ".bin" / "helm"
    assert wrapper.is_file()
    assert environment["PATH"].split(os.pathsep)[0] == str(wrapper.parent)
    assert "proxy.example:911" in wrapper.read_text(encoding="utf-8")


def test_harness_proxy_override_injects_proxy_values_directly():
    override = _harness_proxy_override({
        "HTTP_PROXY": "http://proxy.example:911",
        "HTTPS_PROXY": "http://proxy.example:911",
        "NO_PROXY": "localhost,.svc",
        "http_proxy": "ignored-duplicate",
    })

    assert override is not None
    assert json.loads(override.split("=", 1)[1]) == [
        {"name": "HTTP_PROXY", "value": "http://proxy.example:911"},
        {"name": "HTTPS_PROXY", "value": "http://proxy.example:911"},
        {"name": "NO_PROXY", "value": "localhost,.svc"},
    ]


def test_accelerator_profile_is_derived_from_deployment_manifest():
    execution = SimpleNamespace(configuration_artifacts=[SimpleNamespace(provider_ref="optimized-baseline", content=json.dumps({
        "officialGuide": {
            "renderedManifest": "deviceClassName: gpu.intel.com\nnetworkDeviceClassName: dra.net\n"
        }
    }))])

    assert _execution_accelerator_profile(execution) == "intel-xpu"
    assert _execution_accelerator_profile(execution, "custom.xpu.example") == "custom.xpu.example"


def test_accelerator_profile_is_derived_for_generated_xpu_baseline():
    execution = SimpleNamespace(configuration_artifacts=[SimpleNamespace(
        provider_ref="baseline-vllm",
        content=json.dumps({"runtime": {"image": "ghcr.io/llm-d/llm-d-xpu:v0.8.0"}}),
    )])

    assert _execution_accelerator_profile(execution) == "intel-xpu"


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
async def test_benchmark_storage_falls_back_without_storage_class_or_target_node(monkeypatch):
    calls = []

    async def fake_kubectl(_environment, *arguments, stdin=None):
        calls.append((arguments, stdin))
        return {"items": []} if arguments[0] == "get" else {}

    monkeypatch.setattr(evaluate_router, "_benchmark_kubectl_json", fake_kubectl)
    monkeypatch.delenv("PRISM_K8S_TARGET_NODE", raising=False)

    storage_class, volume = await _prepare_benchmark_storage(
        "00000000-0000-4000-8000-000000000002", "deployment-namespace", {}, None
    )

    manifest = json.loads(calls[1][1])
    persistent_volume = manifest["items"][1]
    assert storage_class == "prism-benchmark-local"
    assert volume == "prism-benchmark-00000000-0000-4000-8000-000000000002"
    assert "nodeAffinity" not in persistent_volume["spec"]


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
    assert persistent_volume["spec"]["accessModes"] == ["ReadWriteOnce"]
    assert persistent_volume["spec"]["nodeAffinity"]["required"]["nodeSelectorTerms"][0][
        "matchExpressions"
    ][0]["values"] == ["smc-18"]


@pytest.mark.asyncio
async def test_benchmark_storage_cleanup_deletes_volume_when_claim_cleanup_fails(monkeypatch):
    calls = []

    async def fake_kubectl(_environment, *arguments, stdin=None):
        calls.append(arguments)
        if arguments[1] == "pvc":
            raise RuntimeError("namespace is gone")
        return {}

    monkeypatch.setattr(evaluate_router, "_benchmark_kubectl_json", fake_kubectl)

    await evaluate_router._cleanup_benchmark_storage("deleted-namespace", "benchmark-volume", {})

    assert calls[-1][:3] == ("delete", "persistentvolume", "benchmark-volume")
