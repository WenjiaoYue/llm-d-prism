"""Creation and retry operations for Configuration-derived deployment runs."""

from __future__ import annotations

from llm_d_bench.deploy.configuration_adapter import DeploymentConfigurationPlanner
from llm_d_bench.deploy.configuration_adapter import configuration_checksum
from llm_d_bench.deploy.contracts import (
    DeploymentCase,
    DeploymentCaseStatus,
    DeploymentRun,
    DeploymentRunCreateRequest,
    DeploymentRunStatus,
)
from llm_d_bench.deploy.run_store import JsonDeploymentRunStore


class DeploymentPlanService:
    def __init__(self, store: JsonDeploymentRunStore, planner: DeploymentConfigurationPlanner | None = None) -> None:
        self._store = store
        self._planner = planner or DeploymentConfigurationPlanner()

    def create_run(self, request: DeploymentRunCreateRequest) -> DeploymentRun:
        configurations = [
            self._apply_runtime_binding(configuration, request)
            for configuration in request.configurations
        ]
        run = DeploymentRun(
            source_configurations=configurations,
            failure_policy=request.failure_policy,
            provenance={
                **request.provenance,
                **({"runtime_binding": request.runtime_binding.model_dump(mode="json")} if request.runtime_binding else {}),
            },
        )
        run.cases = self._planner.plan(configurations, run_id=run.id, provenance=run.provenance)
        return self._store.create_run(run)

    @staticmethod
    def _apply_runtime_binding(configuration, request: DeploymentRunCreateRequest):
        binding = request.runtime_binding
        if binding is None or not binding.environment:
            return configuration
        runtime = configuration.content.get("runtime")
        if not isinstance(runtime, dict):
            raise ValueError("deployable configuration requires content.runtime before runtime binding")
        content = {
            **configuration.content,
            "runtime": {
                **runtime,
                "environment": {
                    **(runtime.get("environment") if isinstance(runtime.get("environment"), dict) else {}),
                    **binding.environment,
                },
            },
        }
        return configuration.model_copy(update={
            "content": content,
            "checksum": configuration_checksum(content),
            "provenance": {
                **configuration.provenance,
                "configuration_checksum": configuration.checksum,
                "runtime_binding_schema": binding.schema_version,
            },
        })

    def retry_case(self, run_id: str, case_id: str) -> DeploymentCase:
        run = self._store.get_run(run_id)
        if run is None:
            raise ValueError(f"deployment run not found: {run_id}")
        case = next((item for item in run.cases if item.id == case_id), None)
        if case is None:
            raise ValueError(f"deployment case not found: {case_id}")
        root_case_id = case.parent_case_id or case.id
        attempts = [item for item in run.cases if (item.parent_case_id or item.id) == root_case_id]
        latest = max(attempts, key=lambda item: item.attempt)
        if latest.id != case.id or case.status not in {DeploymentCaseStatus.FAILED, DeploymentCaseStatus.STOPPED}:
            raise ValueError("only the latest stopped or failed deployment case may be retried")
        retry = case.model_copy(
            update={
                "id": None,
                "status": DeploymentCaseStatus.QUEUED,
                "attempt": case.attempt + 1,
                "parent_case_id": root_case_id,
                "execution_id": None,
                "failure": None,
            }
        )
        retry = DeploymentCase.model_validate(retry.model_dump(exclude_none=True))
        run.cases.append(retry)
        run.status = DeploymentRunStatus.QUEUED
        run.finished_at = None
        self._store.save_run(run)
        return retry