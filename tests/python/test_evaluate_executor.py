import asyncio

import pytest

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunType, default_workload_snapshot, stable_hash
from llm_d_bench.deploy.service import GuideAdapterDeploymentService
from llm_d_bench.services.evaluate_executor import DeploymentServiceRunCaseExecutor, OptimalBenchSuiteCoreExecutor
from llm_d_bench.services.guide_adapter import GuideDefinition, GuideDeploymentArtifact, ValidationResult
from llm_d_bench.services.guide_catalog import GuideCatalog


class _ParityGuideAdapter:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def discover(self) -> GuideDefinition:
        return GuideDefinition("parity-guide", "parity-guide", "guide-hash", "test")

    def validate_inputs(self, definition, cluster_snapshot, overrides) -> ValidationResult:
        self.calls.append("validate")
        return ValidationResult(accepted=overrides == {"replicas": 1})

    async def render(self, definition, overrides) -> GuideDeploymentArtifact:
        self.calls.append("render")
        return GuideDeploymentArtifact("parity-guide", "artifact-hash")

    async def deploy(self, artifact, execution_context) -> dict:
        self.calls.append("deploy")
        return {"namespace": execution_context["namespace"], "endpoint_url": "http://model"}

    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        return ValidationResult(accepted=True)

    async def diagnostics(self, execution) -> dict:
        self.calls.append("diagnostics")
        return {"events": "deployment cleaned"}

    async def cleanup(self, execution, artifact) -> dict:
        self.calls.append("cleanup")
        return {"cleaned_up": True}


class _ParityScenarioClient:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    async def run(self, **kwargs) -> dict:
        self.calls.append(kwargs)
        return {
            "measurement_kind": "deterministic_test_model",
            "metrics": {"throughput_rps": 1.0},
            "artifact_refs": ["object://benchmark/result.json"],
            "evidence_refs": ["benchmark-evidence://result"],
        }


class _FailingParityScenarioClient:
    async def run(self, **kwargs) -> dict:
        del kwargs
        raise RuntimeError("benchmark failed")


class _CancellingParityScenarioClient:
    async def run(self, **kwargs) -> dict:
        del kwargs
        raise asyncio.CancelledError()


class _FailedResultParityScenarioClient:
    async def run(self, **kwargs) -> dict:
        del kwargs
        return {"status": "failed", "error": "benchmark reported failure"}


class _InvalidParityGuideAdapter(_ParityGuideAdapter):
    def validate_inputs(self, definition, cluster_snapshot, overrides) -> ValidationResult:
        self.calls.append("validate")
        return ValidationResult(accepted=False, reasons=["unsupported accelerator"])


class _CancelledCreationParityGuideAdapter(_ParityGuideAdapter):
    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        raise asyncio.CancelledError()


class _CleanupFailureParityGuideAdapter(_ParityGuideAdapter):
    async def cleanup(self, execution, artifact) -> dict:
        self.calls.append("cleanup")
        return {"cleaned_up": False, "error": "provider cleanup failed"}


def test_metric_units_include_normalized_throughput_and_latency() -> None:
    units = OptimalBenchSuiteCoreExecutor._metric_units(
        {
            "throughput_rps": 1.0,
            "output_throughput_tps": 44.8,
            "request_latency_p50_ms": 1121.1,
            "unrelated": "ignored",
        }
    )

    assert units == {
        "throughput_rps": "requests/s",
        "output_throughput_tps": "tokens/s",
        "request_latency_p50_ms": "ms",
    }


def test_executor_normalizes_runtime_evidence_reference_strings() -> None:
    guide = RunGuide(id="guide-id", guide_ref="test-guide", model_id="test-model")
    workload = default_workload_snapshot()
    run = Run(
        id="run-id",
        type=RunType.SUITE,
        input_spec={},
        input_hash=stable_hash({}),
        guides=[guide],
        workloads=[
            {
                "id": "workload-id",
                "workload_id": "workload",
                "workload_ordinal": 0,
                "workload_snapshot": workload,
                "workload_snapshot_hash": stable_hash(workload),
            }
        ],
    )
    case = RunCase(
        id="case-id",
        run_id=run.id,
        guide_id=guide.id,
        workload_id="workload",
        workload_ordinal=0,
        workload_snapshot=workload,
        workload_snapshot_hash=stable_hash(workload),
        input_hash=stable_hash({"case": "case-id"}),
    )

    async def suite_core(*_args):
        return {
            "status": "completed",
            "scenario_results": [
                {"metrics": {"throughput_rps": 1.0}, "measurement_kind": "deterministic_test_model"}
            ],
            "evidence_refs": ["command-evidence://hashed", {"ref": "e2e://probe"}],
        }

    result = asyncio.run(OptimalBenchSuiteCoreExecutor(suite_core).execute(run, case))

    assert result.evidence_refs == [{"ref": "command-evidence://hashed"}, {"ref": "e2e://probe"}]
    assert result.measurement_kind == "deterministic_test_model"


def test_deployment_service_executor_preserves_evaluate_case_observables() -> None:
    run, case = _parity_run_case()
    guide = run.guides[0]
    adapter = _ParityGuideAdapter()
    client = _ParityScenarioClient()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    result = asyncio.run(DeploymentServiceRunCaseExecutor(service, client).execute(run, case))

    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]
    assert client.calls[0]["endpoint_url"] == "http://model"
    assert client.calls[0]["model_name"] == "test-model"
    assert client.calls[0]["benchmark_namespace"] == "llm-d-bench-guide-id"
    assert result.measurement_kind == "deterministic_test_model"
    assert result.metrics == {"throughput_rps": 1.0}
    assert result.artifact_refs == ["guide-artifact://artifact-hash", "object://benchmark/result.json"]
    assert result.evidence_refs == [{"ref": "benchmark-evidence://result"}]
    assert result.quality == {"kubernetes_diagnostics": {"events": "deployment cleaned"}}


def test_deployment_service_executor_cleans_up_after_benchmark_failure() -> None:
    run, case = _parity_run_case()
    adapter = _ParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="benchmark failed") as error:
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _FailingParityScenarioClient()).execute(run, case))

    assert error.value.diagnostics_snapshot == {"events": "deployment cleaned"}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_deployment_service_executor_cleans_up_after_cancellation() -> None:
    run, case = _parity_run_case()
    adapter = _ParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="cancelled") as error:
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _CancellingParityScenarioClient()).execute(run, case))

    assert error.value.diagnostics_snapshot == {"events": "deployment cleaned"}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_deployment_service_executor_rejects_failed_benchmark_result() -> None:
    run, case = _parity_run_case()
    adapter = _ParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="benchmark reported failure") as error:
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _FailedResultParityScenarioClient()).execute(run, case))

    assert error.value.diagnostics_snapshot == {"events": "deployment cleaned"}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_deployment_service_executor_preserves_provider_create_failure_detail() -> None:
    run, case = _parity_run_case()
    adapter = _InvalidParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="unsupported accelerator"):
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _ParityScenarioClient()).execute(run, case))

    assert adapter.calls == ["validate"]


def test_deployment_service_executor_preserves_diagnostics_when_creation_is_cancelled() -> None:
    run, case = _parity_run_case()
    adapter = _CancelledCreationParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="cancelled") as error:
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _ParityScenarioClient()).execute(run, case))

    assert error.value.diagnostics_snapshot == {"events": "deployment cleaned"}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_deployment_service_executor_fails_when_cleanup_fails_after_a_successful_benchmark() -> None:
    run, case = _parity_run_case()
    adapter = _CleanupFailureParityGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    with pytest.raises(RuntimeError, match="deployment cleanup failed") as error:
        asyncio.run(DeploymentServiceRunCaseExecutor(service, _ParityScenarioClient()).execute(run, case))

    assert error.value.diagnostics_snapshot == {"events": "deployment cleaned"}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_deployment_service_executor_preserves_legacy_task_context_overrides() -> None:
    run, case = _parity_run_case()
    run.provenance = {
        "task_context": {
            "model_name": "task-context-model",
            "warmup_enabled": False,
        }
    }
    adapter = _ParityGuideAdapter()
    client = _ParityScenarioClient()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-guide-id")

    asyncio.run(DeploymentServiceRunCaseExecutor(service, client).execute(run, case))

    assert client.calls[0]["model_name"] == "task-context-model"
    assert client.calls[0]["warmup_seconds"] == 0


def _parity_run_case() -> tuple[Run, RunCase]:
    guide = RunGuide(
        id="guide-id",
        guide_ref="parity-guide",
        model_id="test-model",
        deployment_config={"replicas": 1},
    )
    workload = default_workload_snapshot()
    run = Run(
        id="run-id",
        type=RunType.SUITE,
        input_spec={},
        input_hash=stable_hash({}),
        guides=[guide],
        workloads=[
            {
                "id": "workload-id",
                "workload_id": "workload",
                "workload_ordinal": 0,
                "workload_snapshot": workload,
                "workload_snapshot_hash": stable_hash(workload),
            }
        ],
    )
    case = RunCase(
        id="case-id",
        run_id=run.id,
        guide_id=guide.id,
        workload_id="workload",
        workload_ordinal=0,
        workload_snapshot=workload,
        workload_snapshot_hash=stable_hash(workload),
        input_hash=stable_hash({"case": "case-id"}),
    )
    return run, case
