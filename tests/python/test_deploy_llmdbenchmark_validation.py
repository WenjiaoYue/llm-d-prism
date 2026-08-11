import asyncio

import pytest

from llm_d_bench.deploy import (
    ConfigurationArtifact,
    DeploymentArtifact,
    DeploymentCreateRequest,
    DeploymentEndpoint,
    DeploymentExecution,
    DeploymentStatus,
    VersionedPayload,
)
from tests.python.support.local_llmdbenchmark_validation import DeployLlmdBenchmarkValidator


class FakeLocalLlmdBenchmarkClient:
    def __init__(self) -> None:
        self.kwargs: dict[str, object] | None = None

    async def run(self, **kwargs: object) -> dict[str, object]:
        self.kwargs = kwargs
        return {
            "metrics": {"throughput_rps": 1.0},
            "artifact_refs": ["llmdbenchmark-local://summary"],
            "evidence_refs": ["llmdbenchmark-evidence://command"],
            "measurement_kind": "llmdbenchmark_harness",
        }


def _ready_execution() -> DeploymentExecution:
    artifact_input = ConfigurationArtifact(
        schema_version="configuration.v1",
        kind="guide-deployment-config",
        provider_ref="fake-guide",
        checksum="sha256:config",
        content="{}",
    )
    request = DeploymentCreateRequest(configuration_artifacts=[artifact_input])
    artifact = DeploymentArtifact(
        artifact_hash="deployment-artifact",
        configuration_artifact_ids=[artifact_input.artifact_id],
        rendered_payload=VersionedPayload(schema_version="rendered.v1"),
    )
    return DeploymentExecution(
        request_id=request.request_id,
        status=DeploymentStatus.READY,
        artifact=artifact,
        endpoint=DeploymentEndpoint(
            url="http://direct-model.llm-d-bench-run-1.svc:8000",
            model_ref="Qwen/Qwen3-0.6B",
        ),
        namespace="llm-d-bench-run-1",
        configuration_artifacts=[artifact_input],
    )


def test_validator_uses_ready_deployment_endpoint_namespace_and_fixed_workload() -> None:
    client = FakeLocalLlmdBenchmarkClient()
    validator = DeployLlmdBenchmarkValidator(client, model_name="fallback-model")

    result = asyncio.run(validator.validate(_ready_execution().benchmark_input()))

    assert client.kwargs == {
        "endpoint_url": "http://direct-model.llm-d-bench-run-1.svc:8000",
        "model_name": "Qwen/Qwen3-0.6B",
        "benchmark_namespace": "llm-d-bench-run-1",
        "scenario": {"profile_file": "sanity_random.yaml"},
    }
    assert result == {
        "artifact_refs": ["llmdbenchmark-local://summary"],
        "evidence_refs": ["llmdbenchmark-evidence://command"],
        "measurement_kind": "llmdbenchmark_harness",
    }


def test_validator_requires_a_ready_deployment_projection() -> None:
    execution = _ready_execution().model_copy(update={"status": DeploymentStatus.DEPLOYING, "endpoint": None})

    with pytest.raises(ValueError, match="ready deployment"):
        execution.benchmark_input()