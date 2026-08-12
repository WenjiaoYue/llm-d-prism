import asyncio

import pytest

from llm_d_bench.deploy import (
    ConfigurationArtifact,
    DeploymentCreateRequest,
    DeploymentKillRequest,
    DeploymentLogRequest,
    DeploymentStatus,
)
from llm_d_bench.deploy.service import DeploymentCreationCancelled, GuideAdapterDeploymentService
from llm_d_bench.deploy.providers.guide_adapter import GuideDefinition, GuideDeploymentArtifact, ValidationResult
from llm_d_bench.deploy.providers.guide_catalog import GuideCatalog


class FakeGuideAdapter:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def discover(self) -> GuideDefinition:
        return GuideDefinition("fake-guide", "fake://guide", "guide-hash", "test")

    def validate_inputs(self, definition, cluster_snapshot, overrides) -> ValidationResult:
        self.calls.append("validate")
        return ValidationResult(accepted=overrides.get("replicas") == 1)

    async def render(self, definition, overrides) -> GuideDeploymentArtifact:
        self.calls.append("render")
        return GuideDeploymentArtifact("fake-guide", "provider-artifact", source_ref="fake://guide")

    async def deploy(self, artifact, execution_context) -> dict:
        self.calls.append("deploy")
        return {"namespace": execution_context["namespace"], "endpoint_url": "http://model.test"}

    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        return ValidationResult(accepted=True)

    async def diagnostics(self, execution) -> dict:
        self.calls.append("diagnostics")
        return {
            "namespace": execution["namespace"],
            "events": "none",
            "modelserver_logs": "model server ready",
        }

    async def cleanup(self, execution, artifact) -> dict:
        self.calls.append("cleanup")
        return {"cleaned_up": True}


class ReadinessFailureGuideAdapter(FakeGuideAdapter):
    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        raise RuntimeError("readiness command failed")


class NotReadyGuideAdapter(FakeGuideAdapter):
    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        return ValidationResult(accepted=False, reasons=["deployment_not_ready"])


class CleanupFailureGuideAdapter(FakeGuideAdapter):
    async def cleanup(self, execution, artifact) -> dict:
        self.calls.append("cleanup")
        raise RuntimeError("cleanup command failed")


class CancelledDeploymentGuideAdapter(FakeGuideAdapter):
    async def readiness(self, execution) -> ValidationResult:
        self.calls.append("readiness")
        raise asyncio.CancelledError()


def _request(**configuration: object) -> DeploymentCreateRequest:
    return DeploymentCreateRequest(
        configuration_artifacts=[
            ConfigurationArtifact(
                schema_version="configuration.v1",
                kind="guide-deployment-config",
                provider_ref="fake-guide",
                media_type="application/json",
                checksum="sha256:config",
                content='{"replicas": 1}',
            )
        ]
    )


def test_service_creates_kills_and_reads_a_registered_provider_execution() -> None:
    adapter = FakeGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")

    execution = asyncio.run(service.create(_request()))

    assert execution.status == DeploymentStatus.READY
    assert execution.namespace == "llm-d-bench-test"
    assert execution.endpoint.url == "http://model.test"
    assert adapter.calls == ["validate", "render", "deploy", "readiness"]
    assert asyncio.run(service.get(execution.execution_id)) == execution

    killed = asyncio.run(
        service.kill(
            DeploymentKillRequest(
                execution_id=execution.execution_id,
                expected_namespace="llm-d-bench-test",
                reason="test cleanup",
            ),
            execution,
        )
    )

    assert killed.status == DeploymentStatus.CLEANED_UP
    assert adapter.calls[-2:] == ["diagnostics", "cleanup"]
    logs = asyncio.run(
        service.get_logs(DeploymentLogRequest(execution_id=execution.execution_id, sources=["events"]))
    )
    assert logs.entries[0].source == "events"
    assert logs.entries[0].message == "none"


def test_service_rejects_invalid_provider_input_and_kill_mismatch() -> None:
    adapter = FakeGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")
    invalid = _request()
    invalid.configuration_artifacts[0].content = '{"replicas": 2}'

    failed = asyncio.run(service.create(invalid))

    assert failed.status == DeploymentStatus.FAILED
    assert adapter.calls == ["validate"]
    with pytest.raises(ValueError, match="does not match"):
        asyncio.run(service.kill(DeploymentKillRequest(execution_id="other"), failed))


def test_legacy_guide_adapter_service_rejects_multiple_artifacts() -> None:
    adapter = FakeGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")
    request = _request()
    request.configuration_artifacts.append(request.configuration_artifacts[0].model_copy())

    with pytest.raises(ValueError, match="exactly one"):
        asyncio.run(service.create(request))


def test_service_captures_diagnostics_and_cleans_up_after_provider_error() -> None:
    adapter = ReadinessFailureGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")

    failed = asyncio.run(service.create(_request()))

    assert failed.status == DeploymentStatus.FAILED
    assert failed.diagnostics.value["reason"] == "readiness command failed"
    assert failed.diagnostics.value["snapshot"] == {
        "namespace": "llm-d-bench-test",
        "events": "none",
        "modelserver_logs": "model server ready",
    }
    assert failed.diagnostics.value["cleanup"] == {"cleaned_up": True}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_service_captures_diagnostics_and_cleans_up_when_readiness_is_rejected() -> None:
    adapter = NotReadyGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")

    failed = asyncio.run(service.create(_request()))

    assert failed.status == DeploymentStatus.FAILED
    assert failed.namespace == "llm-d-bench-test"
    assert failed.diagnostics.value["reasons"] == ["deployment_not_ready"]
    assert failed.diagnostics.value["cleanup"] == {"cleaned_up": True}
    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]


def test_service_pages_retained_provider_logs_after_cleanup() -> None:
    adapter = FakeGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")
    execution = asyncio.run(service.create(_request()))
    asyncio.run(service.kill(DeploymentKillRequest(execution_id=execution.execution_id), execution))

    first_page = asyncio.run(
        service.get_logs(DeploymentLogRequest(execution_id=execution.execution_id, limit=1))
    )
    second_page = asyncio.run(
        service.get_logs(
            DeploymentLogRequest(execution_id=execution.execution_id, cursor=first_page.next_cursor, limit=1)
        )
    )

    assert first_page.entries[0].source == "workload"
    assert first_page.next_cursor == "1"
    assert second_page.entries[0].source == "events"
    assert second_page.next_cursor is None
    with pytest.raises(ValueError, match="cursor"):
        asyncio.run(service.get_logs(DeploymentLogRequest(execution_id=execution.execution_id, cursor="bad")))


def test_service_retains_diagnostics_when_kill_cleanup_fails() -> None:
    adapter = CleanupFailureGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")
    execution = asyncio.run(service.create(_request()))

    failed = asyncio.run(service.kill(DeploymentKillRequest(execution_id=execution.execution_id), execution))

    retained = asyncio.run(service.get(execution.execution_id))
    assert retained == failed
    assert retained.status == DeploymentStatus.FAILED
    assert retained.diagnostics.value["snapshot"]["events"] == "none"
    assert retained.diagnostics.value["cleanup"] == {
        "cleaned_up": False,
        "error": "cleanup command failed",
    }


def test_service_cleans_up_provider_resources_when_creation_is_cancelled() -> None:
    adapter = CancelledDeploymentGuideAdapter()
    service = GuideAdapterDeploymentService(GuideCatalog([adapter]), lambda _request: "llm-d-bench-test")

    with pytest.raises(DeploymentCreationCancelled) as error:
        asyncio.run(service.create(_request()))

    assert adapter.calls == ["validate", "render", "deploy", "readiness", "diagnostics", "cleanup"]
    assert error.value.execution.diagnostics.value["snapshot"]["events"] == "none"