import asyncio
from pathlib import Path

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.core.run_models import Run, RunCase, RunResult, RunStatus
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.evaluate_executor import OptimalBenchSuiteCoreExecutor
from llm_d_bench.services.evaluate_service import EvaluateService
from llm_d_bench.services.evaluate_worker import EvaluateRunWorker
from llm_d_bench.services.optimalbench_suite_core import OptimalBenchSuiteCore
from llm_d_bench.services.suite_runtime import SuiteRuntime


class SelectiveExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        if case.workload_id == "fails":
            raise RuntimeError("endpoint unavailable")
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_rps": 7.5, "ttft_ms_p95": 42.0},
            units={"throughput_rps": "requests/s", "ttft_ms_p95": "ms"},
        )


class RetryOnceExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        if case.attempt == 1:
            raise RuntimeError("temporary benchmark transport failure")
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_rps": 9.5},
            units={"throughput_rps": "requests/s"},
        )


class MatrixExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        if case.guide_id == run.guides[1].id and case.workload_id == "batch":
            raise RuntimeError("batch endpoint unavailable")
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_rps": float(case.workload_ordinal + 1)},
            units={"throughput_rps": "requests/s"},
            artifact_refs=[f"object://runs/{case.id}/result.json"],
            evidence_refs=[{"case_id": case.id, "source": "matrix-executor"}],
        )


class BlockingExecutor:
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.cancelled = asyncio.Event()

    async def execute(self, run: Run, case: RunCase) -> RunResult:
        del run, case
        self.started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            self.cancelled.set()
            raise


class DiagnosticsExecutor:
    async def execute(self, run: Run, case: RunCase) -> RunResult:
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_rps": 3.0},
            units={"throughput_rps": "requests/s"},
            quality={
                "kubernetes_diagnostics": {
                    "namespace": "llm-d-bench-test",
                    "pods": "pod-a",
                    "events": "event-a",
                    "modelserver_logs": "logs-a",
                }
            },
        )


def test_evaluate_start_requires_explicit_runtime(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen3"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 503
    assert response.json()["code"] == "provider_unavailable"
    assert store.list_runs() == []


def test_evaluate_worker_persists_results_and_partial_success(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=SelectiveExecutor()))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen3"}],
            "workloads": [{"workload_id": "works"}, {"workload_id": "fails"}],
        },
    )

    assert response.status_code == 200
    run = response.json()
    assert run["status"] == "queued"

    persisted = store.get_run(run["id"])
    assert persisted is not None
    assert persisted.status.value == "partially_succeeded"
    assert [case.status.value for case in persisted.cases] == ["succeeded", "failed"]
    assert len(persisted.results) == 1
    assert persisted.results[0].metrics["throughput_rps"] == 7.5
    assert persisted.results[0].units == {"throughput_rps": "requests/s", "ttft_ms_p95": "ms"}
    assert persisted.cases[1].failure.code == "benchmark_execution_failed"


def test_evaluate_worker_persists_successful_case_diagnostics(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=DiagnosticsExecutor()))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen3"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 200
    persisted = store.get_run(response.json()["id"])
    assert persisted is not None
    assert persisted.cases[0].diagnostics_snapshot == {
        "namespace": "llm-d-bench-test",
        "pods": "pod-a",
        "events": "event-a",
        "modelserver_logs": "logs-a",
    }


def test_evaluate_worker_cancels_an_active_case_and_pending_cases(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    run = EvaluateService().create_run(
        store=store,
        name="cancel active run",
        guides=[{"guide_ref": "guide"}],
        workloads=[{"workload_id": "one"}, {"workload_id": "two"}],
    )
    store.transition_run(run.id, RunStatus.QUEUED, reason="test setup")
    executor = BlockingExecutor()
    worker = EvaluateRunWorker(store, executor)

    async def cancel_active_run() -> None:
        task = asyncio.create_task(worker.execute_run(run.id))
        await executor.started.wait()
        store.transition_run(run.id, RunStatus.CANCELLING, reason="test cancellation")
        worker.request_cancel(run.id)
        await task

    asyncio.run(cancel_active_run())

    persisted = store.get_run(run.id)
    assert persisted is not None
    assert executor.cancelled.is_set()
    assert persisted.status.value == "cancelled"
    assert [case.status.value for case in persisted.cases] == ["cancelled", "cancelled"]


def test_evaluate_worker_serializes_queued_runs(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    first_run = EvaluateService().create_run(
        store=store,
        name="first run",
        guides=[{"guide_ref": "guide"}],
        workloads=[{"workload_id": "one"}],
    )
    second_run = EvaluateService().create_run(
        store=store,
        name="second run",
        guides=[{"guide_ref": "guide"}],
        workloads=[{"workload_id": "two"}],
    )
    store.transition_run(first_run.id, RunStatus.QUEUED, reason="test setup")
    store.transition_run(second_run.id, RunStatus.QUEUED, reason="test setup")

    class OrderedBlockingExecutor:
        def __init__(self) -> None:
            self.started: list[str] = []
            self.first_started = asyncio.Event()
            self.second_started = asyncio.Event()

        async def execute(self, run: Run, case: RunCase) -> RunResult:
            del case
            self.started.append(run.id)
            if run.id == first_run.id:
                self.first_started.set()
                await asyncio.Event().wait()
            self.second_started.set()
            return RunResult(
                run_id=run.id,
                run_case_id=run.cases[0].id,
                guide_id=run.cases[0].guide_id,
                workload_id=run.cases[0].workload_id,
                metrics={"throughput_rps": 1.0},
                units={"throughput_rps": "requests/s"},
            )

    async def execute_serially() -> None:
        executor = OrderedBlockingExecutor()
        worker = EvaluateRunWorker(store, executor)
        first_task = asyncio.create_task(worker.execute_run(first_run.id))
        await executor.first_started.wait()
        second_task = asyncio.create_task(worker.execute_run(second_run.id))
        await asyncio.sleep(0)
        assert executor.started == [first_run.id]
        assert store.get_run(second_run.id).status == RunStatus.QUEUED

        store.transition_run(first_run.id, RunStatus.CANCELLING, reason="test cancellation")
        worker.request_cancel(first_run.id)
        await first_task
        await second_task
        assert executor.second_started.is_set()
        assert executor.started == [first_run.id, second_run.id]

    asyncio.run(execute_serially())


def test_multi_guide_shared_workload_matrix_isolates_case_results(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=MatrixExecutor()))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [
                {"guide_ref": "optimized-baseline", "model_id": "qwen3"},
                {"guide_ref": "pd-disaggregation", "model_id": "qwen3"},
            ],
            "workloads": [
                {"workload_id": "interactive", "qps": 1},
                {"workload_id": "batch", "qps": 8},
            ],
        },
    )

    assert response.status_code == 200
    persisted = store.get_run(response.json()["id"])
    assert persisted is not None
    assert persisted.status.value == "partially_succeeded"
    assert len(persisted.cases) == 4
    assert len(persisted.results) == 3
    for workload_id in ("interactive", "batch"):
        hashes = {case.workload_snapshot_hash for case in persisted.cases if case.workload_id == workload_id}
        assert len(hashes) == 1
    assert len({result.run_case_id for result in persisted.results}) == 3
    assert len({result.artifact_refs[0] for result in persisted.results}) == 3
    assert len({result.evidence_refs[0]["case_id"] for result in persisted.results}) == 3

    matrix = client.get(f"/api/v1/evaluate/runs/{persisted.id}/results").json()["matrix"]
    assert [row["workload_id"] for row in matrix] == ["interactive", "batch"]
    assert [len(row["cells"]) for row in matrix] == [2, 2]
    first_cell = matrix[0]["cells"][0]
    assert first_cell["case_id"] in {case.id for case in persisted.cases}
    assert first_cell["guide_ref"] == "optimized-baseline"
    assert first_cell["attempt"] == 1
    assert first_cell["status"] == "succeeded"
    assert first_cell["result"]["artifact_refs"] == [f"object://runs/{first_cell['case_id']}/result.json"]
    assert first_cell["result"]["evidence_refs"] == [{"case_id": first_cell["case_id"], "source": "matrix-executor"}]
    failed_cell = matrix[1]["cells"][1]
    assert failed_cell["guide_ref"] == "pd-disaggregation"
    assert failed_cell["status"] == "failed"
    assert failed_cell["failure"]["code"] == "benchmark_execution_failed"


def test_failed_case_retry_creates_lineage_reexecutes_and_updates_result_matrix(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=RetryOnceExecutor()))

    created = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen3"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )
    assert created.status_code == 200
    run_id = created.json()["id"]
    original = store.get_run(run_id)
    assert original is not None
    original_case = original.cases[0]
    assert original.status.value == "failed"
    assert original_case.status.value == "failed"

    retried = client.post(f"/api/v1/evaluate/runs/{run_id}/cases/{original_case.id}:retry")

    assert retried.status_code == 200
    retry_case = retried.json()["case"]
    persisted = store.get_run(run_id)
    assert persisted is not None
    assert persisted.status.value == "succeeded"
    assert len(persisted.cases) == 2
    assert retry_case["parent_case_id"] == original_case.id
    assert retry_case["attempt"] == 2
    assert persisted.cases[0].workload_snapshot_hash == persisted.cases[1].workload_snapshot_hash
    assert persisted.cases[0].input_hash == persisted.cases[1].input_hash
    assert persisted.results[0].run_case_id == retry_case["id"]

    results = client.get(f"/api/v1/evaluate/runs/{run_id}/results")
    cell = results.json()["matrix"][0]["cells"][0]
    assert cell["case_id"] == retry_case["id"]
    assert cell["attempt"] == 2
    assert cell["result"]["metrics"] == {"throughput_rps": 9.5}


def test_retry_rejects_successful_case(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=SelectiveExecutor()))
    created = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen3"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )
    run_id = created.json()["id"]
    successful_case_id = store.get_run(run_id).cases[0].id

    rejected = client.post(f"/api/v1/evaluate/runs/{run_id}/cases/{successful_case_id}:retry")

    assert rejected.status_code == 409
    assert rejected.json()["code"] == "retry_not_allowed"


def test_suite_core_executor_preserves_shared_workload_and_maps_metrics(tmp_path: Path) -> None:
    calls = []

    async def suite_core(config, scenarios, task_context):
        calls.append((config, scenarios, task_context))
        return {
            "status": "completed",
            "scenario_results": [{"status": "completed", "metrics": {"throughput_tps": 12.0}}],
        }

    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, evaluate_executor=SelectiveExecutor()))
    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "cluster_id": "cluster-a",
            "guides": [{"guide_ref": "pd-disaggregation", "model_id": "qwen3", "deployment_config": {"replicas": 2}}],
            "workloads": [{"workload_id": "interactive", "dataset_ref": "catalog://interactive"}],
        },
    )
    run = store.get_run(response.json()["id"])
    assert run is not None

    result = asyncio.run(OptimalBenchSuiteCoreExecutor(suite_core).execute(run, run.cases[0]))

    assert calls[0][0]["guide"] == "pd-disaggregation"
    assert calls[0][0]["replicas"] == 2
    assert calls[0][1] == [run.cases[0].workload_snapshot]
    assert calls[0][2]["dataset_ref"] == "catalog://interactive"
    assert result.metrics == {"throughput_tps": 12.0}
    assert result.units == {"throughput_tps": "tokens/s"}


def test_app_composes_sandbox_owned_suite_core(tmp_path: Path) -> None:
    events = []

    async def deploy(context, config, values):
        events.append("deploy")
        config["_endpoint_url"] = "http://model"
        return True

    async def run_scenario(**kwargs):
        events.append("scenario")
        return {"status": "completed", "metrics": {"throughput_rps": 3.0}}

    async def teardown(context, config):
        events.append("teardown")

    core = OptimalBenchSuiteCore(
        generate_values=lambda context, config: "values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        root_exists=lambda root: True,
    )
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, optimalbench_suite_core=core))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 200
    run = store.get_run(response.json()["id"])
    assert run is not None
    assert run.status.value == "succeeded"
    assert run.results[0].metrics == {"throughput_rps": 3.0}
    assert events == ["deploy", "scenario", "teardown"]


def test_app_composes_suite_runtime_without_third_party_imports(tmp_path: Path) -> None:
    events = []

    async def deploy(context, config, values):
        events.append(("deploy", values))
        config["_endpoint_url"] = "http://model"
        return True

    async def run_scenario(**kwargs):
        events.append(("scenario", kwargs["benchmark_tool"]))
        return {"status": "completed", "metrics": {"throughput_tps": 4.0}}

    async def teardown(context, config):
        events.append(("teardown", config["config_id"]))

    runtime = SuiteRuntime(
        generate_values=lambda context, config: "sandbox-values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        root_exists=lambda root: True,
    )
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, suite_runtime=runtime))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "guides": [{"guide_ref": "pd-disaggregation", "model_id": "qwen"}],
            "workloads": [{"workload_id": "interactive"}],
        },
    )

    assert response.status_code == 200
    run = store.get_run(response.json()["id"])
    assert run is not None
    assert run.status.value == "succeeded"
    assert run.results[0].metrics == {"throughput_tps": 4.0}
    assert events == [("deploy", "sandbox-values"), ("scenario", "llmdbenchmark"), ("teardown", run.cases[0].guide_id)]


def test_complete_suite_runtime_records_artifacts_and_provenance(tmp_path: Path) -> None:
    async def deploy(context, config, values):
        config["_endpoint_url"] = "http://model"
        return True

    async def run_scenario(**kwargs):
        return {
            "status": "completed",
            "metrics": {"throughput_rps": 8.0},
            "artifact_refs": ["object://runs/raw-result.json"],
            "evidence_refs": [{"provider": "prometheus", "window": "2026-08-09T12:00:00Z"}],
        }

    async def teardown(context, config):
        return None

    runtime = SuiteRuntime(
        generate_values=lambda context, config: "rendered-values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        root_exists=lambda root: True,
    )
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, suite_runtime=runtime))

    response = client.post(
        "/api/v1/evaluate/runs",
        json={
            "cluster_id": "cluster-a",
            "provenance": {"task_context": {"calibration_version": "v1"}},
            "guides": [{"guide_ref": "optimized-baseline", "model_id": "qwen"}],
            "workloads": [{"workload_id": "interactive", "dataset_ref": "catalog://interactive"}],
        },
    )

    run = store.get_run(response.json()["id"])
    assert run is not None
    assert run.status.value == "succeeded"
    assert run.results[0].artifact_refs == ["object://runs/raw-result.json"]
    assert run.results[0].evidence_refs == [{"provider": "prometheus", "window": "2026-08-09T12:00:00Z"}]
    assert run.results[0].deployment_config_signature
    assert run.provenance["task_context"]["calibration_version"] == "v1"


def test_app_rejects_ambiguous_executor_composition() -> None:
    runtime = SuiteRuntime(
        generate_values=lambda context, config: "values",
        deploy=lambda context, config, values: None,
        run_scenario=lambda **kwargs: None,
        teardown=lambda context, config: None,
    )

    try:
        create_app(evaluate_executor=SelectiveExecutor(), suite_runtime=runtime)
    except ValueError as error:
        assert str(error) == "provide only one of evaluate_executor, optimalbench_suite_core, or suite_runtime"
    else:
        raise AssertionError("expected mutually exclusive executor configuration to fail")


def test_suite_runtime_rejects_missing_execution_port() -> None:
    try:
        SuiteRuntime(
            generate_values=lambda context, config: "values",
            deploy=None,
            run_scenario=lambda **kwargs: None,
            teardown=lambda context, config: None,
        )
    except ValueError as error:
        assert str(error) == "suite runtime ports must be callable: deploy"
    else:
        raise AssertionError("missing runtime port should fail during composition")
