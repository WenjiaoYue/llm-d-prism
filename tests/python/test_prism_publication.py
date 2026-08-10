from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError

from fastapi.testclient import TestClient

import llm_d_bench.services.prism_publication as prism_publication
from llm_d_bench.api import create_app
from llm_d_bench.core.publication_models import PublicationStatus
from llm_d_bench.core.run_models import ProblemDetailsModel, Run, RunResult, RunStatus
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.evaluate_service import EvaluateService
from llm_d_bench.services.prism_publication import PrismHttpClient, PrismSubmissionError


class _FakePrismClient:
    def __init__(self) -> None:
        self.payloads = []

    async def submit(self, payload, *, target_state):
        self.payloads.append((payload, target_state))
        return {"success": True, "runId": "prism-server-run", "state": target_state}


class _FailingPrismClient:
    async def submit(self, payload, *, target_state):
        del payload, target_state
        raise PrismSubmissionError("Prism result service is unavailable")


class _RecoveringPrismClient:
    def __init__(self) -> None:
        self.calls = 0

    async def submit(self, payload, *, target_state):
        del payload
        self.calls += 1
        if self.calls == 1:
            raise PrismSubmissionError("Prism result service is unavailable")
        return {"success": True, "runId": "recovered-prism-run", "state": target_state}


class _UnknownOutcomePrismClient:
    async def submit(self, payload, *, target_state):
        del payload, target_state
        raise PrismSubmissionError("Prism result service outcome is unknown", outcome_unknown=True)


def _run_with_results(store: JsonRunStore) -> Run:
    run = EvaluateService().create_run(
        store=store,
        name="publication run",
        guides=[
            {
                "guide_ref": "optimized-baseline",
                "model_id": "qwen3",
                "deployment_config": {"hardware_name": "H100", "accelerator_count": 8},
            }
        ],
        workloads=[{"workload_id": "interactive", "avg_input_tokens": 128, "avg_output_tokens": 32}],
    )
    case = run.cases[0]
    store.record_case_result(
        run.id,
        case.id,
        RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_tps": 123.0, "ttft_ms_p95": 45.0},
            artifact_refs=["object://artifacts/manifest.yaml"],
            evidence_refs=[{"uri": "object://evidence/metrics.json"}],
        ),
    )
    return run


def test_publish_exports_brv02_and_persists_server_run_id(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    prism = _FakePrismClient()
    client = TestClient(create_app(store, prism_result_client=prism))
    run = _run_with_results(store)

    response = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")

    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "submitted"
    assert body["prism_run_id"] == "prism-server-run"
    payload, state = prism.payloads[0]
    assert state == "submitted_pending_review"
    assert payload["format"] == "brv02"
    assert payload["model_name"] == "qwen3"
    assert payload["hardware"] == {"hardware_name": "H100", "accelerator_count": 8}
    assert payload["entries"][0]["raw_report"]["version"] == "0.2"
    assert payload["entries"][0]["raw_report"]["scenario"]["load"]["metadata"]["workload_id"] == "interactive"


def test_publish_is_idempotent_and_never_marks_benchmark_failed(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    prism = _FakePrismClient()
    client = TestClient(create_app(store, prism_result_client=prism))
    run = _run_with_results(store)

    first = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")
    second = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")

    assert first.status_code == second.status_code == 200
    assert first.json()["id"] == second.json()["id"]
    assert len(prism.payloads) == 1
    persisted = store.get_run(run.id)
    assert persisted is not None
    assert persisted.failure is None


def test_failed_cases_are_warnings_not_zero_entries(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    prism = _FakePrismClient()
    client = TestClient(create_app(store, prism_result_client=prism))
    run = _run_with_results(store)
    failed_case = run.cases[0].model_copy(update={"id": "failed-case", "status": RunStatus.FAILED})
    failed_case.failure = ProblemDetailsModel(status=500, title="failed", code="benchmark_execution_failed")
    persisted = store.get_run(run.id)
    assert persisted is not None
    persisted.cases.append(failed_case)
    store._write_json(store._run_path(run.id), persisted.model_dump(mode="json"))

    response = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")

    assert response.status_code == 200
    payload, _ = prism.payloads[0]
    assert len(payload["entries"]) == 1
    assert payload["run_metadata"]["publication_warnings"] == [
        "RunCase failed-case was not published: benchmark_execution_failed"
    ]


def test_invalid_publication_input_is_rejected_before_submission(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    prism = _FakePrismClient()
    client = TestClient(create_app(store, prism_result_client=prism))
    run = EvaluateService().create_run(
        store=store,
        name="missing hardware",
        guides=[{"guide_ref": "guide", "model_id": "qwen3"}],
        workloads=[{"workload_id": "interactive"}],
    )
    case = run.cases[0]
    store.record_case_result(
        run.id,
        case.id,
        RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_tps": 1.0, "ttft_ms_p95": 10.0},
        ),
    )

    response = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")

    assert response.status_code == 422
    assert response.json()["code"] == "invalid_publication"
    assert prism.payloads == []


def test_submission_failure_is_tracked_without_mutating_benchmark_run(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, prism_result_client=_FailingPrismClient()))
    run = _run_with_results(store)

    response = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")

    assert response.status_code == 200
    assert response.json()["status"] == PublicationStatus.FAILED.value
    assert response.json()["failure_code"] == "prism_submission_failed"
    persisted = store.get_run(run.id)
    assert persisted is not None
    assert persisted.results[0].metrics == {"throughput_tps": 123.0, "ttft_ms_p95": 45.0}


def test_publication_can_be_read_and_a_failed_publication_can_retry(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    prism = _RecoveringPrismClient()
    client = TestClient(create_app(store, prism_result_client=prism))
    run = _run_with_results(store)

    failed = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")
    assert failed.status_code == 200
    assert failed.json()["status"] == "failed"
    publication_id = failed.json()["id"]

    fetched = client.get(f"/api/v1/evaluate/runs/{run.id}/publication")
    retried = client.post(f"/api/v1/evaluate/runs/{run.id}/publications/{publication_id}:retry")

    assert fetched.status_code == 200
    assert fetched.json()["id"] == publication_id
    assert retried.status_code == 200
    assert retried.json()["status"] == "submitted"
    assert retried.json()["prism_run_id"] == "recovered-prism-run"
    assert prism.calls == 2


def test_retry_rejects_a_publication_when_its_payload_has_changed(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, prism_result_client=_FailingPrismClient()))
    run = _run_with_results(store)

    failed = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")
    persisted = store.get_run(run.id)
    assert persisted is not None
    persisted.results[0].metrics["throughput_tps"] = 456.0
    store._write_json(store._run_path(run.id), persisted.model_dump(mode="json"))

    response = client.post(f"/api/v1/evaluate/runs/{run.id}/publications/{failed.json()['id']}:retry")

    assert response.status_code == 409
    assert response.json()["code"] == "publication_retry_conflict"


def test_retry_rejects_an_unknown_remote_submission_outcome(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, prism_result_client=_UnknownOutcomePrismClient()))
    run = _run_with_results(store)

    failed = client.post(f"/api/v1/evaluate/runs/{run.id}:publish")
    response = client.post(f"/api/v1/evaluate/runs/{run.id}/publications/{failed.json()['id']}:retry")

    assert failed.status_code == 200
    assert failed.json()["failure_code"] == "prism_submission_outcome_unknown"
    assert response.status_code == 409
    assert response.json()["code"] == "publication_retry_conflict"


def test_prism_http_client_requires_safe_configuration(monkeypatch) -> None:
    monkeypatch.setenv("LLM_D_BENCH_PRISM_URL", "http://prism.internal")
    monkeypatch.setenv("LLM_D_BENCH_PRISM_SERVICE_TOKEN", "secret-token")

    try:
        PrismHttpClient.from_environment()
    except ValueError as error:
        assert "HTTPS Prism origin" in str(error)
    else:
        raise AssertionError("an insecure non-loopback Prism URL must be rejected")

    monkeypatch.setenv("LLM_D_BENCH_PRISM_URL", "https://prism.example.test")
    monkeypatch.setenv("LLM_D_BENCH_PRISM_TIMEOUT_SECONDS", "20")
    configured = PrismHttpClient.from_environment()

    assert configured.base_url == "https://prism.example.test"
    assert configured.timeout_seconds == 20


def test_prism_http_client_redacts_sensitive_remote_error_detail(monkeypatch) -> None:
    client = PrismHttpClient("https://prism.example.test", "service-token")
    response = BytesIO(b"token=remote-token Authorization: Bearer another-secret password: hidden")
    monkeypatch.setattr(
        prism_publication,
        "urlopen",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            HTTPError("https://prism.example.test/api/results", 502, "Bad Gateway", None, response)
        ),
    )

    try:
        client._submit_sync({}, "submitted_pending_review")
    except PrismSubmissionError as error:
        detail = str(error)
    else:
        raise AssertionError("expected the Prism HTTP client to surface a submission error")

    assert "remote-token" not in detail
    assert "another-secret" not in detail
    assert "hidden" not in detail
    assert "[REDACTED]" in detail


def test_create_app_composes_prism_client_from_complete_environment(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv("LLM_D_BENCH_PRISM_URL", "https://prism.example.test")
    monkeypatch.setenv("LLM_D_BENCH_PRISM_SERVICE_TOKEN", "secret-token")

    app = create_app(JsonRunStore(base_dir=str(tmp_path / "run_store")))

    assert app.state.result_publication_service is not None
