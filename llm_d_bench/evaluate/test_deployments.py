"""Tests for ready deployment Model API projection."""

import importlib
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from llm_d_bench.deploy.contracts import DeploymentStatus
from llm_d_bench.utils.kubernetes import PortForwardError

router = importlib.import_module("llm_d_bench.evaluate.router")


def _candidate(execution_id: str, *, endpoint: str = "http://modelserver.namespace.svc:8000"):
    execution = SimpleNamespace(
        status=DeploymentStatus.READY,
        endpoint=SimpleNamespace(url=endpoint, model_ref="Qwen/Qwen3-1.7B"),
        namespace="namespace",
        provenance={
            "cluster_session_id": "11111111-1111-1111-1111-111111111111",
            "cluster_server_id": "cluster-1",
            "preserve_deployment": True,
        },
    )
    case = SimpleNamespace(
        id=f"case-{execution_id}",
        execution_id=execution_id,
        provider_ref="optimized-baseline",
    )
    return execution, case


@pytest.mark.asyncio
async def test_ready_deployments_create_model_api_for_every_execution(monkeypatch):
    first_execution, first_case = _candidate("execution-1")
    second_execution, second_case = _candidate("execution-2", endpoint="http://other.other-ns.svc:9000")
    executions = {"execution-1": first_execution, "execution-2": second_execution}
    run = SimpleNamespace(
        id="run-1", cases=[first_case, second_case], created_at=datetime.now(UTC),
    )
    monkeypatch.setattr(router, "_store", SimpleNamespace(
        list_runs=lambda: [run], get_execution=executions.get,
    ))
    monkeypatch.setattr(
        router, "deployment_runtime_overrides", lambda _session_id: {"KUBECONFIG": "/tmp/kubeconfig"},
    )
    forwarded = []

    async def fake_ensure(namespace, service, remote_port, **kwargs):
        forwarded.append((namespace, service, remote_port, kwargs))
        return SimpleNamespace(id=f"forward-{service}", local_port=18000 + len(forwarded))

    monkeypatch.setattr(router, "ensure_port_forward", fake_ensure)

    response = await router.list_ready_deployments()

    assert len(response["items"]) == 2
    assert {item["model_api_url"] for item in response["items"]} == {
        "http://127.0.0.1:18001/v1/chat/completions",
        "http://127.0.0.1:18002/v1/chat/completions",
    }
    assert [(item[1], item[2]) for item in forwarded] == [("modelserver", 8000), ("other", 9000)]
    assert all(item["port_forward"]["status"] == "ready" for item in response["items"])


@pytest.mark.asyncio
async def test_one_port_forward_failure_does_not_hide_other_deployments(monkeypatch):
    first_execution, first_case = _candidate("execution-1")
    second_execution, second_case = _candidate("execution-2", endpoint="http://other.namespace.svc:9000")
    executions = {"execution-1": first_execution, "execution-2": second_execution}
    run = SimpleNamespace(id="run-1", cases=[first_case, second_case], created_at=datetime.now(UTC))
    monkeypatch.setattr(router, "_store", SimpleNamespace(
        list_runs=lambda: [run], get_execution=executions.get,
    ))
    monkeypatch.setattr(router, "deployment_runtime_overrides", lambda _session_id: {})

    async def fake_ensure(_namespace, service, _remote_port, **_kwargs):
        if service == "modelserver":
            raise PortForwardError("forward failed")
        return SimpleNamespace(id="forward-other", local_port=18002)

    monkeypatch.setattr(router, "ensure_port_forward", fake_ensure)

    response = await router.list_ready_deployments()
    by_execution = {item["deployment_execution_id"]: item for item in response["items"]}

    assert len(by_execution) == 2
    assert by_execution["execution-1"]["port_forward"] == {
        "status": "error", "error": "forward failed",
    }
    assert by_execution["execution-1"]["model_api_url"] is None
    assert by_execution["execution-2"]["model_api_url"] == (
        "http://127.0.0.1:18002/v1/chat/completions"
    )


@pytest.mark.asyncio
async def test_public_model_api_host_binds_forward_to_all_interfaces(monkeypatch):
    execution, case = _candidate("execution-1")
    run = SimpleNamespace(id="run-1", cases=[case], created_at=datetime.now(UTC))
    monkeypatch.setattr(router, "_store", SimpleNamespace(
        list_runs=lambda: [run], get_execution=lambda _execution_id: execution,
    ))
    monkeypatch.setattr(router, "deployment_runtime_overrides", lambda _session_id: {})
    monkeypatch.setenv("PRISM_MODEL_API_PUBLIC_HOST", "prism.example.test")
    forwarded = []

    async def fake_ensure(_namespace, _service, _remote_port, **kwargs):
        forwarded.append(kwargs)
        return SimpleNamespace(id="forward-public", local_port=18003)

    monkeypatch.setattr(router, "ensure_port_forward", fake_ensure)

    response = await router.list_ready_deployments()
    item = response["items"][0]

    assert forwarded[0]["address"] == "0.0.0.0"
    assert item["local_endpoint"] == "http://127.0.0.1:18003"
    assert item["public_endpoint"] == "http://prism.example.test:18003"
    assert item["model_api_url"] == "http://prism.example.test:18003/v1/chat/completions"
    assert item["models_api_url"] == "http://prism.example.test:18003/v1/models"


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
