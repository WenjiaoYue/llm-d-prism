from pathlib import Path

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.core.run_models import Run, RunCase, RunResult
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.workload_catalog import WorkloadCatalog


class _NoopWorker:
    async def execute_run(self, run_id: str) -> None:
        del run_id


class _NeverExecutedExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        del run, case
        raise AssertionError("catalog API tests must not execute benchmark cases")


def _client(tmp_path: Path) -> TestClient:
    app = create_app(
        JsonRunStore(base_dir=str(tmp_path / "run_store")),
        evaluate_executor=_NeverExecutedExecutor(),
        workload_catalog=WorkloadCatalog(),
    )
    app.state.evaluate_worker = _NoopWorker()
    return TestClient(app)


def test_catalog_lists_standard_profiles_and_resolves_versioned_definition(tmp_path: Path) -> None:
    client = _client(tmp_path)

    listed = client.get("/api/v1/workloads")
    resolved = client.get("/api/v1/workloads/prefill-heavy/versions/v1")

    assert listed.status_code == 200
    assert len(listed.json()["items"]) == 8
    assert resolved.status_code == 200
    assert resolved.json()["workload"] == {
        "workload_id": "prefill-heavy",
        "version": "v1",
        "avg_input_tokens": 4096,
        "avg_output_tokens": 64,
        "qps": 2,
        "duration_seconds": 300,
        "workload_category": "prefill-heavy",
    }


def test_catalog_returns_stable_missing_id_and_version_errors(tmp_path: Path) -> None:
    client = _client(tmp_path)

    missing_id = client.get("/api/v1/workloads/missing/versions/v1")
    missing_version = client.post(
        "/api/v1/evaluate/runs:preview",
        json={
            "guides": [{"guide_ref": "guide"}],
            "workloads": [{"catalog_id": "interactive-short", "workload_id": "interactive-short", "version": "v2"}],
        },
    )

    assert missing_id.status_code == 404
    assert missing_id.json()["code"] == "workload_not_found"
    assert missing_version.status_code == 404
    assert missing_version.json()["code"] == "workload_not_found"
    assert "interactive-short@v2" in missing_version.json()["detail"]


def test_catalog_reference_persists_resolved_immutable_workload_snapshot(tmp_path: Path) -> None:
    client = _client(tmp_path)
    payload = {
        "guides": [{"guide_ref": "guide"}],
        "workloads": [{"catalog_id": "decode-heavy", "workload_id": "decode-heavy", "version": "v1"}],
    }

    created = client.post("/api/v1/evaluate/runs", json=payload)
    run_id = created.json()["id"]
    fetched = client.get(f"/api/v1/evaluate/runs/{run_id}")

    assert created.status_code == 200
    snapshot = fetched.json()["workloads"][0]["workload_snapshot"]
    assert snapshot["avg_input_tokens"] == 128
    assert snapshot["avg_output_tokens"] == 1024
    assert snapshot["workload_category"] == "decode-heavy"
    assert "catalog_id" not in snapshot


def test_catalog_reference_rejects_registered_profile_overrides(tmp_path: Path) -> None:
    client = _client(tmp_path)

    response = client.post(
        "/api/v1/evaluate/runs:preview",
        json={
            "guides": [{"guide_ref": "guide"}],
            "workloads": [
                {
                    "catalog_id": "interactive-short",
                    "workload_id": "interactive-short",
                    "version": "v1",
                    "qps": 999,
                }
            ],
        },
    )

    assert response.status_code == 422
    assert response.json()["code"] == "constraint_violation"
    assert response.json()["detail"] == "catalog-backed workloads cannot override registered fields: qps"


def test_catalog_loads_immutable_inference_perf_profiles(tmp_path: Path) -> None:
    profile_root = tmp_path / "inference-perf"
    profile_root.mkdir()
    profile = profile_root / "sanity_random.yaml.in"
    profile.write_text(
        "\n".join(
            (
                "load:",
                "  type: constant",
                "  stages:",
                "    - rate: 1",
                "      duration: 30",
                "api:",
                "  type: completion",
                "  streaming: true",
                "data:",
                "  type: random",
                "  input_distribution: {mean: 384}",
                "  output_distribution: {mean: 50}",
                "",
            )
        ),
        encoding="utf-8",
    )

    definition = WorkloadCatalog.from_inference_perf_profiles(profile_root).list_definitions()[0]

    assert definition.workload_id == "sanity_random"
    assert definition.snapshot["profile_file"] == "sanity_random.yaml"
    assert definition.snapshot["qps"] == 1.0
    assert definition.snapshot["duration_seconds"] == 30.0
    assert definition.snapshot["avg_input_tokens"] == 384
    assert definition.snapshot["avg_output_tokens"] == 50
