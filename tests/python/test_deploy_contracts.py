from datetime import datetime, timezone

import pytest
from pydantic import ValidationError

from llm_d_bench.deploy import (
    ConfigurationArtifact,
    DeploymentArtifact,
    DeploymentEndpoint,
    DeploymentExecution,
    DeploymentKillRequest,
    DeploymentLogEntry,
    DeploymentLogPage,
    DeploymentLogRequest,
    DeploymentCreateRequest,
    DeploymentStatus,
    VersionedPayload,
)


def _payload(version: str, **value: object) -> VersionedPayload:
    return VersionedPayload(schema_version=version, value=value)


def _configuration_artifact(**overrides: object) -> ConfigurationArtifact:
    values = {
        "schema_version": "configuration-artifact.v1",
        "kind": "helm-values",
        "provider_ref": "helm-release",
        "checksum": "sha256:configuration",
        "content": "replicas: 1\n",
    }
    values.update(overrides)
    return ConfigurationArtifact(**values)


def test_deployment_create_request_preserves_configuration_artifact_bundle() -> None:
    request = DeploymentCreateRequest(
        input_schema_version="deploy-request.v2",
        configuration_artifacts=[
            _configuration_artifact(),
            _configuration_artifact(
                kind="kubernetes-manifest",
                provider_ref="manifest-apply",
                checksum="sha256:service",
                content_ref="configuration://artifacts/direct-service.yaml",
                content=None,
            ),
        ],
        deployment_policy=_payload("deployment-policy.v1", namespace_prefix="llm-d-bench-"),
    )

    assert len(request.configuration_artifacts) == 2
    assert request.configuration_artifacts[1].content_ref.endswith("direct-service.yaml")
    assert request.deployment_policy.value["namespace_prefix"] == "llm-d-bench-"


def test_deployment_kill_request_targets_an_existing_execution() -> None:
    request = DeploymentKillRequest(
        input_schema_version="deployment-kill-request.v1",
        execution_id="deployment-execution-1",
        expected_namespace="llm-d-bench-run-1",
        reason="evaluation cancelled",
        provenance={"run_id": "evaluate-run-1"},
    )

    assert request.execution_id == "deployment-execution-1"
    assert request.expected_namespace == "llm-d-bench-run-1"
    assert request.provenance["run_id"] == "evaluate-run-1"


def test_deployment_kill_request_requires_execution_id() -> None:
    with pytest.raises(ValidationError, match="execution_id"):
        DeploymentKillRequest(execution_id="")


def test_deployment_log_query_is_paged_and_can_reference_durable_evidence() -> None:
    request = DeploymentLogRequest(
        execution_id="deployment-execution-1",
        cursor="pod-log-offset-100",
        limit=50,
        sources=["controller", "workload"],
    )
    page = DeploymentLogPage(
        execution_id=request.execution_id,
        entries=[
            DeploymentLogEntry(
                timestamp=datetime.now(timezone.utc),
                source="workload",
                message="model server ready",
                severity="info",
            )
        ],
        next_cursor="pod-log-offset-101",
        complete=False,
        evidence_refs=["deployment-log://deployment-execution-1/page-1"],
    )

    assert request.sources == ["controller", "workload"]
    assert page.entries[0].message == "model server ready"
    assert page.evidence_refs == ["deployment-log://deployment-execution-1/page-1"]


def test_deployment_log_query_rejects_invalid_page_limit() -> None:
    with pytest.raises(ValidationError, match="less than or equal to 1000"):
        DeploymentLogRequest(execution_id="deployment-execution-1", limit=1_001)


def test_ready_execution_projects_inputs_for_benchmark_and_simulation() -> None:
    artifact = DeploymentArtifact(
        artifact_hash="artifact-sha256",
        configuration_artifact_ids=["configuration-1"],
        rendered_payload=_payload("artifact.v1", helm_values={"replicas": 1}),
    )
    execution = DeploymentExecution(
        request_id="request-1",
        status=DeploymentStatus.READY,
        artifact=artifact,
        endpoint=DeploymentEndpoint(url="http://model.namespace.svc:8000", model_ref="qwen"),
        namespace="llm-d-bench-run-1",
        configuration_artifacts=[_configuration_artifact()],
        resource_snapshot=_payload("cluster-snapshot.v1", accelerators=2),
    )

    benchmark = execution.benchmark_input()
    simulation = execution.simulation_input()

    assert benchmark.endpoint.model_ref == "qwen"
    assert simulation.endpoint == benchmark.endpoint
    assert simulation.namespace == "llm-d-bench-run-1"
    assert simulation.resource_snapshot.value == {"accelerators": 2}
    assert simulation.deployment_status == DeploymentStatus.READY


def test_ready_execution_requires_endpoint_and_other_states_cannot_benchmark() -> None:
    artifact = DeploymentArtifact(
        artifact_hash="artifact-sha256",
        configuration_artifact_ids=["configuration-1"],
        rendered_payload=_payload("artifact.v1"),
    )
    with pytest.raises(ValidationError, match="requires an endpoint"):
        DeploymentExecution(
            request_id="request-1",
            status=DeploymentStatus.READY,
            artifact=artifact,
            configuration_artifacts=[_configuration_artifact()],
        )

    deploying = DeploymentExecution(
        request_id="request-1",
        status=DeploymentStatus.DEPLOYING,
        artifact=artifact,
        configuration_artifacts=[_configuration_artifact()],
    )
    with pytest.raises(ValueError, match="ready deployment"):
        deploying.benchmark_input()


def test_configuration_artifact_requires_content_or_reference() -> None:
    with pytest.raises(ValidationError, match="content or content_ref"):
        _configuration_artifact(content=None)