from pathlib import Path

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.core.run_models import Run, RunCase, RunResult
from llm_d_bench.core.run_store import JsonRunStore


class _NeverExecutedExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        raise AssertionError("matrix and retry API tests must not execute benchmark cases")


class _NoopWorker:
    async def execute_run(self, run_id: str) -> None:
        return None


def _client(tmp_path: Path) -> TestClient:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    app = create_app(store, evaluate_executor=_NeverExecutedExecutor())
    app.state.evaluate_worker = _NoopWorker()
    return TestClient(app)


def test_create_run_and_transition(tmp_path: Path) -> None:
    client = _client(tmp_path)
    resp = client.post(
        "/api/v1/runs",
        json={
            "type": "benchmark",
            "guides": [{"guide_ref": "g1"}],
            "workloads": [{"workload_id": "w1", "qps": 3}],
            "input_spec": {"name": "sample"},
        },
    )
    assert resp.status_code == 200
    run = resp.json()
    run_id = run["id"]

    bad = client.post(f"/api/v1/runs/{run_id}/transition", json={"status": "succeeded"})
    assert bad.status_code == 409
    assert bad.json()["code"] == "invalid_state_transition"

    queue = client.post(f"/api/v1/runs/{run_id}/transition", json={"status": "queued"})
    assert queue.status_code == 200


def test_legacy_benchmark_routes_are_retired(tmp_path: Path) -> None:
    client = _client(tmp_path)
    payload = {"model_name": "qwen3", "guide_ref": "agentic-serving"}
    assert client.post("/api/v1/benchmarks/tasks", json=payload).status_code == 404
    assert client.post("/api/benchmark/tasks", json=payload).status_code == 404
    assert client.post("/api/v1/suites/tasks", json={"name": "legacy-suite"}).status_code == 404
    assert client.post("/api/benchmark/suite", json={"name": "legacy-suite"}).status_code == 404


def test_evaluate_preview_and_create_shared_workload_matrix(tmp_path: Path) -> None:
    client = _client(tmp_path)
    payload = {
        "name": "shared workload suite",
        "guides": [
            {"guide_ref": "optimized-baseline"},
            {"guide_ref": "pd-disaggregation"},
        ],
        "workloads": [
            {"workload_id": "interactive-short", "qps": 2},
            {"workload_id": "throughput-batch", "qps": 8},
        ],
    }
    preview = client.post("/api/v1/evaluate/runs:preview", json=payload)
    assert preview.status_code == 200
    assert preview.json()["case_count"] == 4

    created = client.post("/api/v1/evaluate/runs", json=payload)
    assert created.status_code == 200
    run = created.json()
    assert len(run["cases"]) == 4
    hashes_by_workload = {}
    for case in run["cases"]:
        hashes_by_workload.setdefault(case["workload_id"], set()).add(case["workload_snapshot_hash"])
    assert all(len(hashes) == 1 for hashes in hashes_by_workload.values())


def test_evaluate_rejects_incompatible_guide(tmp_path: Path) -> None:
    client = _client(tmp_path)
    resp = client.post(
        "/api/v1/evaluate/runs:preview",
        json={
            "guides": [
                {
                    "guide_ref": "optimized-baseline",
                    "deployment_config": {"supported_workload_ids": ["interactive-short"]},
                }
            ],
            "workloads": [{"workload_id": "throughput-batch"}],
        },
    )
    assert resp.status_code == 200
    preview = resp.json()
    assert preview["can_create"] is False
    assert preview["matrix"][0]["compatible"] is False
    assert "does not support workload" in preview["matrix"][0]["reason"]

    created = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [
                {
                    "guide_ref": "optimized-baseline",
                    "deployment_config": {"supported_workload_ids": ["interactive-short"]},
                }
            ],
            "workloads": [{"workload_id": "throughput-batch"}],
        },
    )
    assert created.status_code == 422
    assert created.json()["code"] == "constraint_violation"


def test_evaluate_retries_only_failed_cases_and_preserves_lineage(tmp_path: Path) -> None:
    client = _client(tmp_path)
    created = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline"}],
            "workloads": [
                {"workload_id": "interactive-short"},
                {"workload_id": "throughput-batch"},
            ],
        },
    )
    assert created.status_code == 200
    run = created.json()
    run_id = run["id"]
    succeeded_case, failed_case = run["cases"]

    assert run["status"] == "queued"
    assert (
        client.post(
            f"/api/v1/runs/{run_id}/cases/{succeeded_case['id']}/status",
            json={"status": "succeeded"},
        ).status_code
        == 200
    )
    aggregate = client.post(
        f"/api/v1/runs/{run_id}/cases/{failed_case['id']}/status",
        json={"status": "failed"},
    )
    assert aggregate.status_code == 200
    assert aggregate.json()["status"] == "partially_succeeded"

    retry = client.post(f"/api/v1/runs/{run_id}/cases/{failed_case['id']}/retry")
    assert retry.status_code == 200
    retried_case = retry.json()["run_case"]
    assert retried_case["parent_case_id"] == failed_case["id"]
    assert retried_case["attempt"] == 2
