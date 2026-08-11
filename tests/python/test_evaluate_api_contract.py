from pathlib import Path

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.core.run_models import ProblemDetailsModel, Run, RunCase, RunResult, RunStatus
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.evaluate_service import EvaluateService
from llm_d_bench.services.guide_adapter import GuideDefinition, ValidationResult
from llm_d_bench.services.guide_catalog import GuideCatalog


class _NeverExecutedExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        raise AssertionError("API contract setup must not execute benchmark cases")


class _SuccessfulExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_rps": 1.0},
            units={"throughput_rps": "requests/s"},
        )


class _GuideAdapter:
    def __init__(self, guide_id: str) -> None:
        self._definition = GuideDefinition(guide_id, "llm-d@test", f"{guide_id}-hash", "supported-core")

    def discover(self):
        return self._definition

    def validate_inputs(self, definition, cluster_snapshot, overrides):
        del definition, cluster_snapshot
        if overrides.get("model_id") == "unregistered-model":
            return ValidationResult(accepted=False, reasons=["unsupported_model_mapping"])
        return ValidationResult(accepted=True)


def _client(tmp_path: Path) -> tuple[TestClient, JsonRunStore]:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    catalog = GuideCatalog([_GuideAdapter("guide-a"), _GuideAdapter("guide-b")])
    return TestClient(create_app(store, evaluate_executor=_NeverExecutedExecutor(), guide_catalog=catalog)), store


def _queued_run(store: JsonRunStore) -> Run:
    run = EvaluateService().create_run(
        store=store,
        name="contract run",
        guides=[{"guide_ref": "guide-a"}, {"guide_ref": "guide-b"}],
        workloads=[{"workload_id": "interactive"}],
    )
    return store.transition_run(run.id, RunStatus.QUEUED, reason="test setup")


def test_evaluate_preview_is_complete_and_deterministic(tmp_path: Path) -> None:
    client, _ = _client(tmp_path)
    response = client.post(
        "/api/v1/evaluate/runs:preview",
        json={
            "guides": [{"guide_ref": "guide-a"}, {"guide_ref": "guide-b"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 200
    body = response.json()
    assert body["can_create"] is True
    assert body["case_count"] == 2
    assert body["estimated_duration_seconds"] == 600
    assert body["estimated_resources"] == {
        "case_count": 2,
        "maximum_parallel_cases": 1,
        "execution_model": "sequential_per_run",
    }


def test_evaluate_templates_expose_shared_workload_profiles(tmp_path: Path) -> None:
    client, _ = _client(tmp_path)

    response = client.get("/api/v1/evaluate/templates")

    assert response.status_code == 200
    templates = response.json()["items"]
    assert [item["id"] for item in templates] == [
        "interactive-short@v1",
        "batch-throughput@v1",
        "long-context@v1",
        "burst@v1",
        "long-output@v1",
        "multi-turn@v1",
        "prefill-heavy@v1",
        "decode-heavy@v1",
    ]
    assert templates[0]["workload"]["catalog_id"] == "interactive-short"
    assert templates[0]["workload"]["qps"] == 1


def test_evaluate_catalog_lists_only_registered_guides_and_rejects_unknown_guide(tmp_path: Path) -> None:
    client, _ = _client(tmp_path)

    catalog = client.get("/api/v1/evaluate/guides")
    rejected = client.post(
        "/api/v1/evaluate/runs:preview",
        json={"guides": [{"guide_ref": "unregistered"}], "workloads": [{"workload_id": "interactive"}]},
    )

    assert [item["guide_id"] for item in catalog.json()["items"]] == ["guide-a", "guide-b"]
    assert rejected.status_code == 422
    assert rejected.json()["code"] == "unsupported_guide_mapping"


def test_evaluate_preview_rejects_invalid_registered_deployment_inputs(tmp_path: Path) -> None:
    client, _ = _client(tmp_path)

    response = client.post(
        "/api/v1/evaluate/runs:preview",
        json={
            "guides": [{"guide_ref": "guide-a", "model_id": "unregistered-model"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 422
    assert response.json()["code"] == "constraint_violation"
    assert "unsupported_model_mapping" in response.json()["detail"]


def test_evaluate_results_keeps_failed_cells_distinct_from_metrics(tmp_path: Path) -> None:
    client, store = _client(tmp_path)
    run = _queued_run(store)
    first_case, second_case = run.cases
    store.record_case_result(
        run.id,
        first_case.id,
        RunResult(
            run_id=run.id,
            run_case_id=first_case.id,
            guide_id=first_case.guide_id,
            workload_id=first_case.workload_id,
            metrics={"throughput_rps": 8.5},
            units={"throughput_rps": "requests/s"},
            artifact_refs=["object://runs/first.json"],
        ),
    )
    store.update_case_status(
        run.id,
        second_case.id,
        RunStatus.FAILED,
        failure=ProblemDetailsModel(status=500, title="case failed", code="benchmark_execution_failed"),
    )

    response = client.get(f"/api/v1/evaluate/runs/{run.id}/results")

    assert response.status_code == 200
    cells = response.json()["matrix"][0]["cells"]
    assert cells[0]["result"]["metrics"] == {"throughput_rps": 8.5}
    assert cells[0]["result"]["artifact_refs"] == ["object://runs/first.json"]
    assert cells[1]["result"] is None
    assert cells[1]["failure"]["code"] == "benchmark_execution_failed"
    assert cells[0]["workload_snapshot"] == {"workload_id": "interactive"}
    assert cells[0]["workload_snapshot_hash"]
    assert cells[0]["guide_deployment_config"] == {}
    assert cells[1]["retry_lineage"] == [
        {
            "case_id": second_case.id,
            "attempt": 1,
            "status": "failed",
            "failure": {
                "status": 500,
                "title": "case failed",
                "detail": None,
                "type": "about:blank",
                "code": "benchmark_execution_failed",
            },
        }
    ]
    assert response.json()["guide_comparison"] == [
        {"guide_ref": "guide-a", "succeeded_cases": 1, "failed_cases": 0, "average_throughput_rps": 8.5},
        {"guide_ref": "guide-b", "succeeded_cases": 0, "failed_cases": 1, "average_throughput_rps": None},
    ]
    assert response.json()["workload_breakdown"] == [
        {"workload_id": "interactive", "succeeded_cases": 1, "failed_cases": 1}
    ]


def test_evaluate_cancel_marks_running_runs_as_cancelling(tmp_path: Path) -> None:
    client, store = _client(tmp_path)
    queued_run = _queued_run(store)

    cancelled = client.post(f"/api/v1/evaluate/runs/{queued_run.id}:cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"

    running_run = _queued_run(store)
    store.transition_run(running_run.id, RunStatus.RUNNING, reason="test setup")
    cancelling = client.post(f"/api/v1/evaluate/runs/{running_run.id}:cancel")
    assert cancelling.status_code == 200
    assert cancelling.json()["status"] == "cancelling"

    repeated = client.post(f"/api/v1/evaluate/runs/{running_run.id}:cancel")
    assert repeated.status_code == 200
    assert repeated.json()["status"] == "cancelling"

    terminal = client.post(f"/api/v1/evaluate/runs/{queued_run.id}:cancel")
    assert terminal.status_code == 409
    assert terminal.json()["code"] == "invalid_state_transition"

    missing = client.post("/api/v1/evaluate/runs/missing:cancel")
    assert missing.status_code == 404
    assert missing.json()["code"] == "run_not_found"


def test_terminal_case_diagnostics_return_persisted_snapshot(tmp_path: Path) -> None:
    client, store = _client(tmp_path)
    run = _queued_run(store)
    case = run.cases[0]
    snapshot = {
        "namespace": "llm-d-bench-guide-a",
        "pods": "pod-a Running",
        "events": "Normal Ready",
        "modelserver_logs": "model ready",
        "captured_at": "2026-08-10T12:00:00Z",
    }
    store.update_case_diagnostics(run.id, case.id, snapshot)
    store.update_case_status(run.id, case.id, RunStatus.FAILED)

    response = client.get(f"/api/v1/evaluate/runs/{run.id}/cases/{case.id}/diagnostics")

    assert response.status_code == 200
    assert response.json() == {"available": True, "source": "snapshot", **snapshot}


def test_evaluate_run_creation_honors_idempotency_key(tmp_path: Path) -> None:
    client, store = _client(tmp_path)
    payload = {
        "name": "idempotent run",
        "guides": [{"guide_ref": "guide-a"}],
        "workloads": [{"workload_id": "interactive"}],
    }
    headers = {"Idempotency-Key": "evaluate-request-1"}

    first = client.post("/api/v1/evaluate/runs", json=payload, headers=headers)
    second = client.post("/api/v1/evaluate/runs", json=payload, headers=headers)
    conflict = client.post(
        "/api/v1/evaluate/runs",
        json={**payload, "name": "different request"},
        headers=headers,
    )

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["id"] == second.json()["id"]
    assert len(store.list_runs()) == 1
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "idempotency_conflict"


def test_reconciliation_retains_queued_runs_and_fails_interrupted_cases(tmp_path: Path) -> None:
    _, store = _client(tmp_path)
    queued_run = _queued_run(store)
    interrupted_run = _queued_run(store)
    store.transition_run(interrupted_run.id, RunStatus.RUNNING, reason="test setup")
    store.update_case_status(interrupted_run.id, interrupted_run.cases[0].id, RunStatus.RUNNING)

    summary = store.recover_incomplete_runs()

    queued = store.get_run(queued_run.id)
    interrupted = store.get_run(interrupted_run.id)
    assert summary["queued_for_resume"] == 1
    assert summary["running_to_failed"] == 1
    assert queued is not None
    assert queued.status == RunStatus.QUEUED
    assert interrupted is not None
    assert interrupted.status == RunStatus.FAILED
    assert interrupted.cases[0].status == RunStatus.FAILED
    assert interrupted.cases[0].failure.code == "recovery_failed"


def test_lifespan_executes_queued_run_after_restart(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    queued_run = _queued_run(store)
    app = create_app(store, evaluate_executor=_SuccessfulExecutor())

    with TestClient(app):
        persisted = store.get_run(queued_run.id)

    assert persisted is not None
    assert persisted.status == RunStatus.SUCCEEDED
    assert persisted.cases[0].status == RunStatus.SUCCEEDED
    assert persisted.results[0].metrics == {"throughput_rps": 1.0}


def test_lifespan_reclaims_interrupted_case_namespaces(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    interrupted_run = _queued_run(store)
    store.transition_run(interrupted_run.id, RunStatus.RUNNING, reason="test setup")
    store.update_case_status(interrupted_run.id, interrupted_run.cases[0].id, RunStatus.RUNNING)
    reclaimed: list[set[str]] = []

    async def reclaimer(guide_ids: set[str]) -> None:
        reclaimed.append(guide_ids)

    with TestClient(create_app(store, evaluate_executor=_NeverExecutedExecutor(), namespace_reclaimer=reclaimer)):
        pass

    assert reclaimed == [{interrupted_run.cases[0].guide_id}]
    persisted = store.get_run(interrupted_run.id)
    assert persisted is not None
    assert persisted.status == RunStatus.FAILED
