"""Tests for the public deployment query API."""

import asyncio
import importlib
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from llm_d_bench.deploy.contracts import DeploymentCaseStatus, DeploymentStatus

router = importlib.import_module("llm_d_bench.deploy.router")
executions = importlib.import_module("llm_d_bench.deploy.executions")


@pytest.mark.asyncio
async def test_deployment_run_scheduling_is_idempotent():
    from llm_d_bench.deploy.application import DeploymentRunManager

    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    class Worker:
        async def execute_run(self, run_id):
            nonlocal calls
            assert run_id == "run-1"
            calls += 1
            started.set()
            await release.wait()

    manager = DeploymentRunManager(store=SimpleNamespace())
    worker = Worker()
    manager._schedule_run("run-1", worker)
    manager._schedule_run("run-1", worker)
    await started.wait()
    assert calls == 1
    release.set()
    await manager._run_tasks["run-1"]


def _execution(execution_id: str, status: DeploymentStatus, metadata=None):
    return SimpleNamespace(
        execution_id=execution_id,
        status=status,
        endpoint=(
            SimpleNamespace(url=f"http://{execution_id}.namespace.svc:8000")
            if status == DeploymentStatus.READY
            else None
        ),
        forwarded_endpoint=None,
        namespace="namespace",
        artifact=SimpleNamespace(manifest_ref="vllm/manifest.yaml"),
        provenance={
            "cluster_server_id": "cluster-1",
            "cluster_session_id": "session-1",
            "preserve_deployment": True,
        },
        metadata=metadata,
        created_at=datetime.now(UTC),
        updated_at=None,
    )


def _case(execution_id: str):
    return SimpleNamespace(
        id=f"case-{execution_id}",
        run_id="run-1",
        execution_id=execution_id,
        provider_ref="optimized-baseline",
        status=DeploymentCaseStatus.READY,
        create_request=SimpleNamespace(
            configuration_artifacts=[SimpleNamespace(content='{"model":{"name":"Qwen"}}')],
            deployment_policy=SimpleNamespace(value={"deployment_name": "qwen"}),
        ),
    )


@pytest.mark.asyncio
async def test_list_ready_executions_is_side_effect_free_and_filtered(monkeypatch):
    ready = _execution("execution-ready", DeploymentStatus.READY)
    failed = _execution("execution-failed", DeploymentStatus.FAILED)
    run = SimpleNamespace(
        id="run-1",
        provenance={"cluster_server_id": "cluster-1"},
        cases=[_case(ready.execution_id), _case(failed.execution_id)],
        created_at=datetime.now(UTC),
    )
    store = {ready.execution_id: ready, failed.execution_id: failed}
    monkeypatch.setattr(
        executions,
        "_store",
        SimpleNamespace(list_runs=lambda: [run], get_execution=store.get),
    )

    response = await router.list_executions(
        status=DeploymentStatus.READY,
        cluster_id="cluster-1",
    )

    assert len(response["items"]) == 1
    assert response["items"][0] == {
        "execution_id": "execution-ready",
        "status": "ready",
        "cluster_id": "cluster-1",
        "cluster_session_id": "session-1",
        "namespace": "namespace",
        "name": "qwen",
        "display_name": "",
        "description": "",
        "model": "Qwen",
        "backend": "vllm",
        "guide": "optimized-baseline",
        "endpoint": "http://execution-ready.namespace.svc:8000",
        "forwarded_endpoint": None,
        "replicas": None,
        "tensor_parallel_size": None,
        "image": None,
        "preserve_deployment": True,
        "created_at": ready.created_at.isoformat(),
        "updated_at": None,
    }


@pytest.mark.asyncio
async def test_execution_payload_omits_run_and_case_identifiers(monkeypatch):
    """run_id/case_id stay inside Deploy and must not leak to API consumers."""
    ready = _execution("execution-ready", DeploymentStatus.READY)
    run = SimpleNamespace(
        id="run-1",
        provenance={"cluster_server_id": "cluster-1"},
        cases=[_case(ready.execution_id)],
        created_at=datetime.now(UTC),
    )
    monkeypatch.setattr(
        executions,
        "_store",
        SimpleNamespace(list_runs=lambda: [run], get_execution=lambda _id: ready),
    )

    payload = await router.get_execution("execution-ready")

    assert payload["execution_id"] == "execution-ready"
    assert "run_id" not in payload
    assert "case_id" not in payload


@pytest.mark.asyncio
async def test_get_execution_reports_missing_execution(monkeypatch):
    monkeypatch.setattr(
        executions,
        "_store",
        SimpleNamespace(list_runs=lambda: [], get_execution=lambda _id: None),
    )

    with pytest.raises(HTTPException) as error:
        await router.get_execution("absent")

    assert error.value.status_code == 404


@pytest.mark.asyncio
async def test_list_executions_rejects_other_cluster(monkeypatch):
    ready = _execution("execution-ready", DeploymentStatus.READY)
    run = SimpleNamespace(
        id="run-1",
        provenance={"cluster_server_id": "cluster-1"},
        cases=[_case(ready.execution_id)],
        created_at=datetime.now(UTC),
    )
    monkeypatch.setattr(
        executions,
        "_store",
        SimpleNamespace(list_runs=lambda: [run], get_execution=lambda _id: ready),
    )

    response = await router.list_executions(cluster_id="cluster-2")

    assert response == {"items": []}
