"""Durable worker coordination for unified Evaluate runs."""

from __future__ import annotations

from llm_d_bench.core.run_models import ProblemDetailsModel, RunStatus
from llm_d_bench.core.run_store import JsonRunStore, RunStoreError
from llm_d_bench.services.evaluate_executor import RunCaseExecutionError, RunCaseExecutor


class EvaluateRunWorker:
    """Executes queued cases and persists partial-success semantics."""

    def __init__(self, store: JsonRunStore, executor: RunCaseExecutor) -> None:
        self._store = store
        self._executor = executor

    async def execute_run(self, run_id: str) -> None:
        run = self._store.get_run(run_id)
        if run is None or run.status != RunStatus.QUEUED:
            return
        self._store.transition_run(run_id, RunStatus.RUNNING, reason="evaluate worker started")

        while True:
            current = self._store.get_run(run_id)
            if current is None or current.status != RunStatus.RUNNING:
                return
            case = next((item for item in current.cases if item.status == RunStatus.QUEUED), None)
            if case is None:
                break
            self._store.update_case_status(run_id, case.id, RunStatus.RUNNING)
            try:
                result = await self._executor.execute(current, case)
                snapshot = result.quality.get("kubernetes_diagnostics")
                if isinstance(snapshot, dict):
                    self._store.update_case_diagnostics(run_id, case.id, snapshot)
                self._store.record_case_result(run_id, case.id, result)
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
