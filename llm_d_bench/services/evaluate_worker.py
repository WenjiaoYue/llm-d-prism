"""Durable worker coordination for unified Evaluate runs."""

from __future__ import annotations

import asyncio

from llm_d_bench.core.run_models import ProblemDetailsModel, RunStatus
from llm_d_bench.core.run_store import JsonRunStore, RunStoreError
from llm_d_bench.services.evaluate_executor import RunCaseExecutionCancelled, RunCaseExecutionError, RunCaseExecutor


class EvaluateRunWorker:
    """Executes queued cases and persists partial-success semantics."""

    def __init__(self, store: JsonRunStore, executor: RunCaseExecutor) -> None:
        self._store = store
        self._executor = executor
        self._active_cases: dict[str, asyncio.Task[object]] = {}
        self._run_lock = asyncio.Lock()

    def request_cancel(self, run_id: str) -> None:
        """Interrupt the active benchmark task; teardown runs in the suite core."""
        active_case = self._active_cases.get(run_id)
        if active_case is not None and not active_case.done():
            active_case.cancel()

    async def execute_run(self, run_id: str) -> None:
        """Run one Evaluate Run at a time to prevent concurrent cluster deployments."""
        async with self._run_lock:
            await self._execute_run(run_id)

    async def _execute_run(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status != RunStatus.QUEUED:
            return
        self._store.transition_run(run_id, RunStatus.RUNNING, reason="evaluate worker started")

        while True:
            current = self._store.get_run(run_id)
            if current is None:
                return
            if current.status == RunStatus.CANCELLING:
                self._cancel_remaining(run_id)
                return
            if current.status != RunStatus.RUNNING:
                return
            case = next((item for item in current.cases if item.status == RunStatus.QUEUED), None)
            if case is None:
                break
            self._store.update_case_status(run_id, case.id, RunStatus.RUNNING)
            active_case = asyncio.current_task()
            if active_case is not None:
                self._active_cases[run_id] = active_case
            try:
                result = await self._executor.execute(current, case)
                snapshot = result.quality.get("kubernetes_diagnostics")
                if isinstance(snapshot, dict):
                    self._store.update_case_diagnostics(run_id, case.id, snapshot)
                self._store.record_case_result(run_id, case.id, result)
            except asyncio.CancelledError:
                self._store.update_case_status(run_id, case.id, RunStatus.CANCELLED)
                self._cancel_remaining(run_id)
                return
            except RunCaseExecutionCancelled as exc:
                if exc.diagnostics_snapshot is not None:
                    self._store.update_case_diagnostics(run_id, case.id, exc.diagnostics_snapshot)
                self._store.update_case_status(run_id, case.id, RunStatus.CANCELLED)
                self._cancel_remaining(run_id)
                return
            except Exception as exc:
                if isinstance(exc, RunCaseExecutionError) and exc.diagnostics_snapshot is not None:
                    self._store.update_case_diagnostics(run_id, case.id, exc.diagnostics_snapshot)
                self._store.update_case_status(
                    run_id,
                    case.id,
                    RunStatus.FAILED,
                    failure=ProblemDetailsModel(
                        status=500,
                        title="benchmark case failed",
                        detail=str(exc),
                        code="benchmark_execution_failed",
                    ),
                )
            finally:
                self._active_cases.pop(run_id, None)

        self._aggregate(run_id)

    def _aggregate(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status != RunStatus.RUNNING:
            return
        cases_by_root = {}
        for case in run.cases:
            root_case_id = case.parent_case_id or case.id
            cases_by_root.setdefault(root_case_id, []).append(case)
        cases = [max(attempts, key=lambda item: item.attempt) for attempts in cases_by_root.values()]
        terminal_case_statuses = {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED}
        if not cases or any(case.status not in terminal_case_statuses for case in cases):
            return
        succeeded = any(case.status == RunStatus.SUCCEEDED for case in cases)
        failed = any(case.status == RunStatus.FAILED for case in cases)
        if succeeded and failed:
            target = RunStatus.PARTIALLY_SUCCEEDED
        elif succeeded:
            target = RunStatus.SUCCEEDED
        else:
            target = RunStatus.FAILED
        try:
            self._store.transition_run(run_id, target, reason="evaluate case aggregation")
        except RunStoreError:
            return

    def _cancel_remaining(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status != RunStatus.CANCELLING:
            return
        for case in run.cases:
            if case.status in {RunStatus.QUEUED, RunStatus.RUNNING}:
                self._store.update_case_status(run_id, case.id, RunStatus.CANCELLED)
        try:
            self._store.transition_run(run_id, RunStatus.CANCELLED, reason="evaluate run cancellation completed")
        except RunStoreError:
            return
