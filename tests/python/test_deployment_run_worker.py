import asyncio

from llm_d_bench.deploy.configuration_adapter import DeploymentConfigurationPlanner, configuration_checksum
from llm_d_bench.deploy.contracts import (
    DeployableConfiguration,
    DeploymentArtifact,
    DeploymentEndpoint,
    DeploymentExecution,
    DeploymentRunCreateRequest,
    DeploymentRunStatus,
    DeploymentStatus,
    VersionedPayload,
)
from llm_d_bench.deploy.plan_service import DeploymentPlanService
from llm_d_bench.deploy.run_store import JsonDeploymentRunStore
from llm_d_bench.deploy.worker import DeploymentRunWorker


class _ReadyDeploymentService:
    def __init__(self) -> None:
        self.provider_refs: list[str] = []

    async def create(self, request):
        artifact_input = request.configuration_artifacts[0]
        self.provider_refs.append(artifact_input.provider_ref)
        return DeploymentExecution(
            request_id=request.request_id,
            status=DeploymentStatus.READY,
            artifact=DeploymentArtifact(
                artifact_hash=artifact_input.checksum,
                configuration_artifact_ids=[artifact_input.artifact_id],
                rendered_payload=VersionedPayload(schema_version="rendered.v1"),
            ),
            endpoint=DeploymentEndpoint(url=f"http://{artifact_input.provider_ref}.test"),
            namespace=f"llm-d-bench-{artifact_input.provider_ref}",
            configuration_artifacts=[artifact_input],
        )


def _configuration(guide_name: str) -> DeployableConfiguration:
    content = {
        "model": {"name": "Qwen/Qwen3-0.6B"},
        "decode": {"replicaCount": 1, "tensorParallelSize": 1},
    }
    return DeployableConfiguration(
        type=guide_name,
        format="helm",
        content=content,
        checksum=configuration_checksum(content),
    )


def test_worker_deploys_configuration_cases_in_source_order(tmp_path) -> None:
    store = JsonDeploymentRunStore(str(tmp_path / "deploy_store"))
    run = DeploymentPlanService(store, DeploymentConfigurationPlanner()).create_run(
        DeploymentRunCreateRequest(configurations=[_configuration("guide-a"), _configuration("guide-b")])
    )
    service = _ReadyDeploymentService()

    asyncio.run(DeploymentRunWorker(store, service).execute_run(run.id))

    persisted = store.get_run(run.id)
    assert persisted is not None
    assert persisted.status == DeploymentRunStatus.SUCCEEDED
    assert service.provider_refs == ["guide-a", "guide-b"]
    assert [case.ordinal for case in persisted.cases] == [0, 1]
    assert [case.execution_id is not None for case in persisted.cases] == [True, True]
    first_execution = store.get_execution(persisted.cases[0].execution_id or "")
    assert first_execution is not None
    assert first_execution.endpoint.url == "http://guide-a.test"