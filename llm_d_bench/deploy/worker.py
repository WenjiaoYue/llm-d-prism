"""Sequential execution and cancellation of Deploy-owned deployment runs."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

from llm_d_bench.deploy.contracts import (
    DeploymentCaseStatus,
    DeploymentKillRequest,
    DeploymentRunStatus,
    DeploymentStatus,
    ProblemDetails,
)
from llm_d_bench.deploy.run_store import JsonDeploymentRunStore
from llm_d_bench.deploy.service import DeploymentCreationCancelled, DeploymentService


class DeploymentRunWorker:
    def __init__(self, store: JsonDeploymentRunStore, service: DeploymentService) -> None:
        self._store = store
        self._service = service
        self._run_lock = asyncio.Lock()
        self._active_task: asyncio.Task[object] | None = None

    def request_cancel(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status not in {DeploymentRunStatus.QUEUED, DeploymentRunStatus.RUNNING}:
            return
        run.status = DeploymentRunStatus.CANCELLING
        self._store.save_run(run)
        if self._active_task is not None and not self._active_task.done():
            self._active_task.cancel()

    async def execute_run(self, run_id: str) -> None:
        async with self._run_lock:
            await self._execute_run(run_id)

    async def _execute_run(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status != DeploymentRunStatus.QUEUED:
            return
        run.status = DeploymentRunStatus.RUNNING
        run.started_at = datetime.now(timezone.utc)
        self._store.save_run(run)
        while True:
            run = self._store.get_run(run_id)
            if run is None:
                return
            if run.status == DeploymentRunStatus.CANCELLING:
                self._cancel_pending(run)
                return
            case = self._next_case(run)
            if case is None:
                self._aggregate(run)
                return
            case.status = DeploymentCaseStatus.RENDERING
            self._store.save_run(run)
            self._active_task = asyncio.current_task()
            try:
                execution = await self._service.create(case.create_request)
                self._store.save_execution(execution)
                case.execution_id = execution.execution_id
                if execution.status == DeploymentStatus.READY:
                    case.status = DeploymentCaseStatus.READY
                else:
                    case.status = DeploymentCaseStatus.FAILED
                    case.failure = ProblemDetails(
                        status=500,
                        title="deployment case failed",
                        detail=self._failure_detail(execution),
                        code="deployment_failed",
                    )
            except DeploymentCreationCancelled as error:
                self._store.save_execution(error.execution)
                case.execution_id = error.execution.execution_id
                case.status = DeploymentCaseStatus.CANCELLED
            except asyncio.CancelledError:
                if case.execution_id is not None:
                    execution = self._store.get_execution(case.execution_id)
                    if execution is not None:
                        cleaned = await self._service.kill(
                            DeploymentKillRequest(execution_id=execution.execution_id, reason="deployment run cancelled"),
                            execution,
                        )
                        self._store.save_execution(cleaned)
                case.status = DeploymentCaseStatus.CANCELLED
                self._store.save_run(run)
                self._cancel_pending(run)
                return
            except Exception as error:
                case.status = DeploymentCaseStatus.FAILED
                case.failure = ProblemDetails(
                    status=500,
                    title="deployment case failed",
                    detail=str(error),
                    code="deployment_failed",
                )
            finally:
                self._active_task = None
            self._store.save_run(run)
            if case.status == DeploymentCaseStatus.FAILED and run.failure_policy == "stop":
                self._cancel_pending(run)
                return

    @staticmethod
    def _next_case(run):
        ready = {case.id for case in run.cases if case.status == DeploymentCaseStatus.READY}
        return next(
            (
                case
                for case in sorted(run.cases, key=lambda item: (item.ordinal, item.attempt))
                if case.status == DeploymentCaseStatus.QUEUED and set(case.depends_on).issubset(ready)
            ),
            None,
        )

    def _cancel_pending(self, run) -> None:
        for case in run.cases:
            if case.status in {DeploymentCaseStatus.QUEUED, DeploymentCaseStatus.RENDERING, DeploymentCaseStatus.DEPLOYING}:
                case.status = DeploymentCaseStatus.CANCELLED
        run.status = DeploymentRunStatus.CANCELLED
        run.finished_at = datetime.now(timezone.utc)
        self._store.save_run(run)

    def _aggregate(self, run) -> None:
        cases = self._latest_cases(run)
        if all(case.status == DeploymentCaseStatus.READY for case in cases):
            run.status = DeploymentRunStatus.SUCCEEDED
        elif any(case.status == DeploymentCaseStatus.READY for case in cases):
            run.status = DeploymentRunStatus.PARTIALLY_SUCCEEDED
        else:
            run.status = DeploymentRunStatus.FAILED
        run.finished_at = datetime.now(timezone.utc)
        self._store.save_run(run)

    @staticmethod
    def _latest_cases(run):
        roots = {case.parent_case_id or case.id for case in run.cases}
        return [
            max(
                (case for case in run.cases if (case.parent_case_id or case.id) == root),
                key=lambda item: item.attempt,
            )
            for root in roots
        ]

    @staticmethod
    def _failure_detail(execution) -> str:
        diagnostics = execution.diagnostics.value if execution.diagnostics else {}
        return str(diagnostics.get("reason") or diagnostics.get("reasons") or "deployment did not become ready")