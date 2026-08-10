import asyncio
from pathlib import Path

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.guide_adapter import GuideDefinition, GuideDeploymentArtifact, ValidationResult
from llm_d_bench.services.guide_catalog import GuideCatalog
from llm_d_bench.services.sandbox_suite_runtime import SandboxSuiteRuntimeBuilder


class FakeGuideAdapter:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def discover(self):
        return GuideDefinition("optimized-baseline", "llm-d@abc", "guide-hash", "verified-core")

    def validate_inputs(self, definition, cluster_snapshot, overrides):
        self.calls.append("validate")
        return ValidationResult(accepted=True)

    async def render(self, definition, overrides):
        self.calls.append("render")
        assert overrides["rendered_values_hash"]
        assert overrides["replicas"] == 2
        return GuideDeploymentArtifact(definition.guide_id, "artifact-hash", "guide.yaml")

    async def deploy(self, artifact, execution_context):
        self.calls.append("deploy")
        assert execution_context["namespace"] == "llm-d-bench-run-1"
        return {"namespace": execution_context["namespace"], "endpoint_url": "http://model"}

    async def readiness(self, execution):
        self.calls.append("readiness")
        return ValidationResult(accepted=True)

    async def rollback(self, execution, artifact):
        return {"rolled_back": True}

    async def cleanup(self, execution, artifact):
        self.calls.append("cleanup")
        return {"cleaned_up": True}


class FakeScenarioClient:
    def __init__(self) -> None:
        self.calls: list[tuple[str, int]] = []

    async def run(self, **kwargs):
        self.calls.append((kwargs["endpoint_url"], kwargs["warmup_seconds"]))
        return {
            "status": "completed",
            "metrics": {"throughput_rps": 9.0},
            "artifact_refs": ["object://benchmark/raw.json"],
        }


class FailingScenarioClient:
    async def run(self, **kwargs):
        del kwargs
        raise RuntimeError("harness failed")


def test_sandbox_runtime_composes_adapter_render_deploy_scenario_and_cleanup() -> None:
    adapter = FakeGuideAdapter()
    scenarios = FakeScenarioClient()
    runtime = SandboxSuiteRuntimeBuilder(
        GuideCatalog([adapter]), scenarios, lambda context, config: "llm-d-bench-run-1", root_exists=lambda root: True,
    ).build()
    core = runtime.build_core()

    result = asyncio.run(core.run(
        {"config_id": "guide-1", "guide": "optimized-baseline", "replicas": 2},
        [{"name": "interactive"}],
        {"model_name": "qwen", "endpoint_url": "http://fallback"},
    ))

    assert result["status"] == "completed"
    assert result["artifact_refs"] == ["guide-artifact://artifact-hash", "object://benchmark/raw.json"]
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "cleanup"]

    assert scenarios.calls == [("http://model", 10)]


def test_sandbox_runtime_rejects_unregistered_guide_without_scenario_execution() -> None:
    scenarios = FakeScenarioClient()
    runtime = SandboxSuiteRuntimeBuilder(
        GuideCatalog(), scenarios, lambda context, config: "llm-d-bench-run-1", root_exists=lambda root: True,
    ).build()

    result = asyncio.run(runtime.build_core().run(
        {"config_id": "unknown", "guide": "unknown"}, [{"name": "interactive"}], {},
    ))

    assert result["status"] == "deploy_failed"
    assert result["error"] == "unsupported_guide_mapping"
    assert scenarios.calls == []


def test_sandbox_runtime_retains_a_failed_namespace_only_when_explicitly_enabled() -> None:
    adapter = FakeGuideAdapter()
    runtime = SandboxSuiteRuntimeBuilder(
        GuideCatalog([adapter]),
        FailingScenarioClient(),
        lambda context, config: "llm-d-bench-run-1",
        root_exists=lambda root: True,
        retain_namespace_on_failure=True,
    ).build()

    result = asyncio.run(runtime.build_core().run(
        {"config_id": "guide-1", "guide": "optimized-baseline", "replicas": 2},
        [{"name": "interactive"}],
        {"model_name": "qwen"},
    ))

    assert result["status"] == "benchmark_failed", result["error"]
    assert adapter.calls == ["validate", "render", "deploy", "readiness"]
    assert result["evidence_refs"] == ["retained-namespace://llm-d-bench-run-1"]


def test_sandbox_runtime_executes_evaluate_run_when_explicitly_composed(tmp_path: Path) -> None:
    adapter = FakeGuideAdapter()
    scenarios = FakeScenarioClient()
    runtime = SandboxSuiteRuntimeBuilder(
        GuideCatalog([adapter]), scenarios, lambda context, config: "llm-d-bench-run-1", root_exists=lambda root: True,
    ).build()
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, suite_runtime=runtime, guide_catalog=GuideCatalog([adapter])))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen", "deployment_config": {"replicas": 2}}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    run = store.get_run(response.json()["id"])
    assert run is not None
    assert run.status.value == "succeeded", run.cases[0].failure
    assert run.results[0].artifact_refs == ["guide-artifact://artifact-hash", "object://benchmark/raw.json"]
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "cleanup"]
