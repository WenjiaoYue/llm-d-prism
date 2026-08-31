"""Tests for Evaluate deployment benchmark support."""

import importlib
from types import SimpleNamespace

import pytest

router = importlib.import_module("llm_d_bench.evaluate.router")


@pytest.mark.parametrize("preserve_deployment", [False, True])
def test_failed_benchmark_always_cleans_owned_deployment(preserve_deployment):
    assert router._should_cleanup_deployment(
        owns_deployment=True,
        benchmark_succeeded=False,
        case={"preserve_deployment": preserve_deployment},
    )


def test_successful_benchmark_keeps_deployment_only_when_requested():
    assert router._should_cleanup_deployment(
        owns_deployment=True, benchmark_succeeded=True, case={"preserve_deployment": False}
    )
    assert not router._should_cleanup_deployment(
        owns_deployment=True, benchmark_succeeded=True, case={"preserve_deployment": True}
    )


def test_evaluation_does_not_clean_external_deployment():
    assert not router._should_cleanup_deployment(
        owns_deployment=False, benchmark_succeeded=False, case={"preserve_deployment": False}
    )


@pytest.mark.asyncio
async def test_delete_terminal_endpoint_benchmark_removes_record_and_results(monkeypatch, tmp_path):
    run_id = "00000000-0000-4000-8000-000000000001"
    run = {"kind": "benchmark", "id": run_id, "status": "failed"}
    records = tmp_path / "records"
    results = tmp_path / "results"
    records.mkdir()
    output = results / run_id
    output.mkdir(parents=True)
    (records / f"{run_id}.json").write_text("{}", encoding="utf-8")
    (output / "report.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(router, "_benchmark_directory", records)
    monkeypatch.setattr(router, "_results_root", results)
    monkeypatch.setattr(router, "_get", lambda kind, record_id: run if (kind, record_id) == ("benchmark", run_id) else None)

    await router.delete_benchmark_run(run_id)

    assert not (records / f"{run_id}.json").exists()
    assert not output.exists()


@pytest.mark.asyncio
async def test_delete_active_endpoint_benchmark_is_rejected(monkeypatch):
    run_id = "00000000-0000-4000-8000-000000000002"
    monkeypatch.setattr(router, "_get", lambda _kind, _record_id: {"id": run_id, "status": "running"})

    with pytest.raises(router.HTTPException, match="must be cancelled") as raised:
        await router.delete_benchmark_run(run_id)

    assert raised.value.status_code == 409


@pytest.mark.asyncio
async def test_delete_workflow_deletes_owned_deployments_and_records(monkeypatch, tmp_path):
    workflow = {
        "id": "workflow-1",
        "status": "succeeded",
        "deployment_run_id": "legacy-deployment",
        "cases": [
            {"deployment_run_id": "deployment-1", "evaluation_run_id": "benchmark-1"},
            {"deployment_run_id": "deployment-1", "evaluation_run_id": "benchmark-2"},
        ],
    }
    deleted_deployments = []

    class Worker:
        def __init__(self, run_id):
            self.run_id = run_id

        async def delete_run(self, run_id):
            assert run_id == self.run_id
            deleted_deployments.append(run_id)

    monkeypatch.setattr(router, "_get", lambda kind, record_id: workflow if (kind, record_id) == ("workflow", "workflow-1") else None)
    monkeypatch.setattr(router, "_store", SimpleNamespace(get_run=lambda _run_id: object()))
    monkeypatch.setattr(
        router,
        "deployment_run_manager",
        SimpleNamespace(worker_for_run=lambda run_id: Worker(run_id)),
    )
    monkeypatch.setattr(router, "_path", lambda kind, record_id: tmp_path / kind / f"{record_id}.json")
    for kind, record_id in [("workflow", "workflow-1"), ("benchmark", "benchmark-1"), ("benchmark", "benchmark-2")]:
        path = router._path(kind, record_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("{}", encoding="utf-8")

    await router.delete_workflow_run("workflow-1")

    assert set(deleted_deployments) == {"legacy-deployment", "deployment-1"}
    assert not router._path("workflow", "workflow-1").exists()
    assert not router._path("benchmark", "benchmark-1").exists()
    assert not router._path("benchmark", "benchmark-2").exists()


@pytest.mark.asyncio
async def test_delete_workflow_keeps_records_when_deployment_cleanup_fails(monkeypatch, tmp_path):
    workflow = {
        "id": "workflow-1",
        "status": "failed",
        "cases": [{"deployment_run_id": "deployment-1", "evaluation_run_id": "benchmark-1"}],
    }

    class Worker:
        async def delete_run(self, _run_id):
            raise ValueError("reconnect the deployment cluster")

    monkeypatch.setattr(router, "_get", lambda _kind, _record_id: workflow)
    monkeypatch.setattr(router, "_store", SimpleNamespace(get_run=lambda _run_id: object()))
    monkeypatch.setattr(router, "deployment_run_manager", SimpleNamespace(worker_for_run=lambda _run_id: Worker()))
    monkeypatch.setattr(router, "_path", lambda kind, record_id: tmp_path / kind / f"{record_id}.json")
    workflow_path = router._path("workflow", "workflow-1")
    workflow_path.parent.mkdir(parents=True)
    workflow_path.write_text("{}", encoding="utf-8")

    with pytest.raises(router.HTTPException, match="reconnect the deployment cluster") as raised:
        await router.delete_workflow_run("workflow-1")

    assert raised.value.status_code == 409
    assert workflow_path.exists()


def test_managed_benchmark_runtime_uses_versioned_cache(monkeypatch, tmp_path):
    monkeypatch.delenv("LLM_D_BENCHMARK_EXECUTABLE", raising=False)
    monkeypatch.delenv("LLM_D_BENCHMARK_ROOT", raising=False)
    monkeypatch.setenv("LLM_D_BENCHMARK_CACHE_DIR", str(tmp_path))
    monkeypatch.setattr(router.shutil, "which", lambda _name: None)
    root = tmp_path / "llmdbenchmark" / router._BENCHMARK_REVISION
    executable = root / ".venv" / "bin" / "llmdbenchmark"
    executable.parent.mkdir(parents=True)
    executable.write_text("#!/bin/sh\n", encoding="utf-8")

    assert router._benchmark_runtime() == (str(executable), root)
