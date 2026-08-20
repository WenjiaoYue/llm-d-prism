"""Application service for creating and operating deployment runs."""

from __future__ import annotations

import asyncio

from llm_d_bench.cluster import deployment_runtime_overrides
from llm_d_bench.deploy.contracts import DeploymentRunCreateRequest
from llm_d_bench.deploy.contracts import DeploymentCaseStatus, DeploymentRunStatus
from llm_d_bench.deploy.plan_service import DeploymentPlanService
from llm_d_bench.deploy.run_store import JsonDeploymentRunStore
from llm_d_bench.deploy.runtime.composition import (
    RuntimeConfigurationError,
    build_deployment_service_from_environment,
    resolve_deployment_source,
)
from llm_d_bench.deploy.worker import DeploymentRunWorker


class DeploymentRunManager:
    """Compose Deploy storage, runtime selection, and background scheduling."""

    def __init__(self, store: JsonDeploymentRunStore | None = None) -> None:
        self.store = store or JsonDeploymentRunStore()
        self._default_worker: DeploymentRunWorker | None = None
        self._run_workers: dict[str, DeploymentRunWorker] = {}

    def worker_for_run(self, run_id: str) -> DeploymentRunWorker:
        cached = self._run_workers.get(run_id)
        if cached is not None:
            return cached
        run = self.store.get_run(run_id)
        if run is None:
            raise ValueError("deployment run not found")
        worker = self._worker(run)
        self._run_workers[run_id] = worker
        return worker

    async def start_run(self, request: DeploymentRunCreateRequest):
        deployment_source = request.provenance.get("deployment_source")
        if deployment_source is not None and not isinstance(deployment_source, dict):
            raise ValueError("provenance.deployment_source must be an object")
        request.provenance["deployment_source"] = resolve_deployment_source(deployment_source)
        run = DeploymentPlanService(self.store).create_run(request)
        worker = self._worker(run)
        self._run_workers[run.id] = worker
        asyncio.create_task(worker.execute_run(run.id))
        return run

    def resume_run(self, run_id: str) -> None:
        """Reschedule a persisted run interrupted before it created an execution."""
        run = self.store.get_run(run_id)
        if run is None:
            raise ValueError("deployment run not found")
        interrupted = [
            case for case in run.cases
            if case.status == DeploymentCaseStatus.RENDERING and case.execution_id is None
        ]
        if run.status == DeploymentRunStatus.RUNNING and interrupted:
            for case in interrupted:
                case.status = DeploymentCaseStatus.QUEUED
            run.status = DeploymentRunStatus.QUEUED
            self.store.save_run(run)
        if run.status != DeploymentRunStatus.QUEUED:
            return
        worker = self.worker_for_run(run_id)
        asyncio.create_task(worker.execute_run(run_id))

    def _worker(self, run=None) -> DeploymentRunWorker:
        source = run.provenance.get("deployment_source") if run else None
        resolved_repository = source.get("resolved_repository") if isinstance(source, dict) else None
        runtime_overrides = deployment_runtime_overrides(run.provenance.get("cluster_session_id") if run else None)
        if not resolved_repository:
            if runtime_overrides:
                return self._build_worker(runtime_overrides)
            if self._default_worker is None:
                self._default_worker = self._build_worker(None)
            return self._default_worker
        return self._build_worker({"LLM_D_ROOT": str(resolved_repository), **runtime_overrides})

    def _build_worker(self, environment: dict[str, str] | None) -> DeploymentRunWorker:
        configured = build_deployment_service_from_environment(environment)
        if configured is None:
            raise RuntimeConfigurationError("local Deploy runtime is disabled")
        service, _catalog = configured
        return DeploymentRunWorker(self.store, service)


deployment_run_manager = DeploymentRunManager()