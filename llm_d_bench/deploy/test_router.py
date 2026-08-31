"""Tests for the public deployment query API."""

import asyncio
import importlib
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from llm_d_bench.deploy.contracts import DeploymentCaseStatus, DeploymentStatus

router = importlib.import_module("llm_d_bench.deploy.router")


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


def _execution(execution_id: str, status: DeploymentStatus):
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
        created_at=datetime.now(UTC),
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
    executions = {ready.execution_id: ready, failed.execution_id: failed}
    monkeypatch.setattr(
        router,
        "_store",
        SimpleNamespace(list_runs=lambda: [run], get_execution=executions.get),
    )

    response = await router.list_executions(
        status=DeploymentStatus.READY,
        cluster_id="cluster-1",
    )

    assert len(response["items"]) == 1
    assert response["items"][0] == {
        "execution_id": "execution-ready",
        "run_id": "run-1",
        "case_id": "case-execution-ready",
        "status": "ready",
        "model": "Qwen",
        "namespace": "namespace",
        "endpoint": "http://execution-ready.namespace.svc:8000",
        "forwarded_endpoint": None,
        "guide": "optimized-baseline",
        "cluster_id": "cluster-1",
        "cluster_session_id": "session-1",
        "preserve_deployment": True,
        "created_at": ready.created_at.isoformat(),
    }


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
        router,
        "_store",
        SimpleNamespace(list_runs=lambda: [run], get_execution=lambda _id: ready),
    )

    response = await router.list_executions(cluster_id="cluster-2")

    assert response == {"items": []}
