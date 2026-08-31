"""HTTP API for local Configuration-driven deployment runs."""

from __future__ import annotations

import asyncio
import json
import logging

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from llm_d_bench.deploy.application import deployment_run_manager
from llm_d_bench.deploy.contracts import (
    DeploymentCaseStatus,
    DeploymentRunCreateRequest,
    DeploymentRunStatus,
    DeploymentStatus,
)
from llm_d_bench.deploy.endpoint import (
    DeploymentEndpointResolutionError,
    resolve_deployment_endpoint,
)
from llm_d_bench.deploy import monitoring as deployment_monitoring
from llm_d_bench.utils.kubernetes import PortForwardError

router = APIRouter(prefix="/api/v1/deployments", tags=["deployments"])
_store = deployment_run_manager.store
_refresh_task: asyncio.Task[None] | None = None
logger = logging.getLogger(__name__)


class CleanCaseRequest(BaseModel):
    preserve_rendered_overlay: bool = False


class RebindClusterSessionRequest(BaseModel):
    cluster_session_id: str


async def _refresh_deployment_record(run) -> None:
    try:
        refreshable_cases = {
            DeploymentCaseStatus.DEPLOYING,
            DeploymentCaseStatus.READY,
            DeploymentCaseStatus.FAILED,
        }
        if not any(
            case.execution_id and case.status in refreshable_cases
            for case in run.cases
        ) or not deployment_run_manager.has_available_source(run):
            return
        worker = deployment_run_manager.worker_for_run(run.id)
        await worker.refresh_run_executions(run.id)
    except Exception:
        logger.exception("Unable to refresh deployment run %s", run.id)


async def _refresh_all_deployment_records() -> None:
    refreshable_statuses = {
        DeploymentRunStatus.RUNNING,
        DeploymentRunStatus.SUCCEEDED,
        DeploymentRunStatus.PARTIALLY_SUCCEEDED,
    }
    await asyncio.gather(*(
        _refresh_deployment_record(run)
        for run in _store.list_runs()
        if run.status in refreshable_statuses
    ))


async def _refresh_deployment_records() -> None:
    while True:
        await asyncio.sleep(300)
        await _refresh_all_deployment_records()


@router.on_event("startup")
async def start_deployment_record_refresh() -> None:
    global _refresh_task
    for run in _store.list_runs():
        if run.status == DeploymentRunStatus.CANCELLING:
            deployment_run_manager.reconcile_interrupted_cancellation(run.id)
        elif run.status in {DeploymentRunStatus.QUEUED, DeploymentRunStatus.RUNNING}:
            deployment_run_manager.resume_run(run.id)
    if _refresh_task is None or _refresh_task.done():
        _refresh_task = asyncio.create_task(_refresh_deployment_records())


@router.on_event("shutdown")
async def stop_deployment_record_refresh() -> None:
    global _refresh_task
    if _refresh_task is not None:
        _refresh_task.cancel()
        _refresh_task = None


@router.post("/runs")
async def create_run(request: DeploymentRunCreateRequest):
    try:
        return await deployment_run_manager.start_run(request)
    except ValueError as error:
        raise HTTPException(status_code=503, detail=str(error)) from error


def _list_runs(query: str = ""):
    needle = query.lower().strip()
    runs = list(reversed(_store.list_runs()))
    if not needle:
        return runs
    return [
        run for run in runs
        if needle in run.id.lower() or any(
            needle in case.provider_ref.lower()
            or needle in str(case.create_request.deployment_policy.value.get("deployment_name", "")).lower()
            or needle in str(_store.get_execution(case.execution_id).namespace if case.execution_id and _store.get_execution(case.execution_id) else "").lower()
            for case in run.cases
        )
    ]


@router.get("")
async def list_deployments(query: str = ""):
    """List deployment runs for clients that use the collection root."""
    return _list_runs(query)


@router.get("/runs")
async def list_runs(query: str = ""):
    return _list_runs(query)


@router.get("/executions")
async def list_executions(
    status: DeploymentStatus | None = None,
    cluster_id: str = "",
):
    """List deployment executions without creating endpoint port-forwards."""
    items: list[dict] = []
    for run in reversed(_store.list_runs()):
        if cluster_id and str(run.provenance.get("cluster_server_id") or "") != cluster_id:
            continue
        for case in run.cases:
            if not case.execution_id:
                continue
            execution = _store.get_execution(case.execution_id)
            if execution is None or (status is not None and execution.status != status):
                continue
            deployment = _deployment_payload(case, execution)
            created_at = getattr(execution, "created_at", None) or getattr(run, "created_at", None)
            items.append({
                "execution_id": execution.execution_id,
                "run_id": run.id,
                "case_id": case.id,
                "status": execution.status.value,
                "model": deployment.get("model_name"),
                "namespace": execution.namespace,
                "endpoint": execution.endpoint.url if execution.endpoint else None,
                "forwarded_endpoint": execution.forwarded_endpoint,
                "guide": case.provider_ref,
                "cluster_id": execution.provenance.get("cluster_server_id"),
                "cluster_session_id": execution.provenance.get("cluster_session_id"),
                "preserve_deployment": bool(execution.provenance.get("preserve_deployment")),
                "created_at": created_at.isoformat() if hasattr(created_at, "isoformat") else created_at,
            })
    items.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {"items": items}


@router.get("/cluster/{cluster_id}")
async def list_cluster_deployments(cluster_id: str):
    """List deployment records (cases) targeting a specific cluster."""
    deployments: list[dict] = []
    for run in reversed(_store.list_runs()):
        if str(run.provenance.get("cluster_server_id") or "") != cluster_id:
            continue
        for case in run.cases:
            execution = _store.get_execution(case.execution_id) if case.execution_id else None
            deployments.append(_deployment_payload(case, execution))
    return deployments


@router.get("/cluster/{cluster_id}/monitoring")
async def list_cluster_deployment_monitoring(cluster_id: str):
    """Report per-deployment observability state for a cluster."""
    try:
        return await deployment_monitoring.get_cluster_status(cluster_id)
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error


@router.post("/runs/{run_id}/cases/{case_id}/monitoring/{action}")
async def manage_deployment_monitoring(
    run_id: str,
    case_id: str,
    action: str,
    cluster_id: str = "",
):
    """Install/enable/disable/uninstall observability for one deployment."""
    handlers = {
        "install": deployment_monitoring.install,
        "enable": deployment_monitoring.enable,
        "disable": deployment_monitoring.disable,
        "uninstall": deployment_monitoring.uninstall,
    }
    handler = handlers.get(action)
    if handler is None:
        raise HTTPException(
            status_code=404, detail=f"unknown monitoring action '{action}'"
        )
    try:
        return await handler(cluster_id, run_id, case_id)
    except deployment_monitoring.DeploymentMonitoringError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": error.code, "message": error.message},
        ) from error
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error


@router.post("/runs/{run_id}/cases/{case_id}/endpoint")
async def connect_deployment_endpoint(run_id: str, case_id: str):
    """Port-forward a deployment's in-cluster endpoint and return a reachable URL."""
    try:
        resolved = await resolve_deployment_endpoint(run_id, case_id)
    except DeploymentEndpointResolutionError as error:
        status_code = 422 if "missing namespace" in str(error) else 404
        raise HTTPException(status_code=status_code, detail=str(error)) from error
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except PortForwardError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error

    return {
        "success": True,
        "id": resolved.forward_id,
        "local_port": resolved.local_port,
        "endpoint": resolved.endpoint,
        "namespace": resolved.namespace,
        "service": resolved.service,
        "remote_port": resolved.remote_port,
    }


@router.get("/runs/{run_id}")
async def get_run(run_id: str):
    run = _store.get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="deployment run not found")
    return run


@router.delete("/runs/{run_id}", status_code=204)
async def delete_run(run_id: str) -> None:
    try:
        await deployment_run_manager.worker_for_run(run_id).delete_run(run_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.post("/runs/{run_id}/cancel", status_code=202)
async def cancel_run(run_id: str) -> dict[str, str]:
    run = _store.get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="deployment run not found")
    if run.status.value not in {"queued", "running", "cancelling"}:
        raise HTTPException(status_code=409, detail="deployment run is not active")
    deployment_run_manager.worker_for_run(run_id).request_cancel(run_id)
    return {"id": run_id, "status": "cancelling"}


@router.post("/runs/{run_id}/cluster-session", status_code=204)
async def rebind_cluster_session(run_id: str, request: RebindClusterSessionRequest) -> None:
    try:
        deployment_run_manager.rebind_cluster_session(run_id, request.cluster_session_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@router.get("/runs/{run_id}/cases/{case_id}")
async def get_case(run_id: str, case_id: str):
    case = _store.get_case(run_id, case_id)
    if case is None:
        raise HTTPException(status_code=404, detail="deployment case not found")
    execution = _store.get_execution(case.execution_id) if case.execution_id else None
    return _case_response(case, execution)


@router.post("/runs/{run_id}/cases/{case_id}/refresh")
async def refresh_case(run_id: str, case_id: str):
    try:
        execution = await deployment_run_manager.worker_for_run(run_id).refresh_case_execution(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return _case_response(_store.get_case(run_id, case_id), execution)


@router.get("/runs/{run_id}/cases/{case_id}/logs")
async def get_case_logs(run_id: str, case_id: str, limit: int = 200):
    try:
        return await deployment_run_manager.worker_for_run(run_id).get_case_logs(run_id, case_id, limit=min(max(limit, 1), 1000))
    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error


@router.post("/runs/{run_id}/cases/{case_id}/stop")
async def stop_case(run_id: str, case_id: str):
    try:
        case, execution = await deployment_run_manager.worker_for_run(run_id).stop_case(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _case_response(case, execution)


@router.post("/runs/{run_id}/cases/{case_id}/restart")
async def restart_case(run_id: str, case_id: str):
    try:
        case = await deployment_run_manager.worker_for_run(run_id).restart_case(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"case": case}


@router.post("/runs/{run_id}/cases/{case_id}/clean")
async def clean_case(run_id: str, case_id: str, request: CleanCaseRequest):
    try:
        case, execution = await deployment_run_manager.worker_for_run(run_id).clean_case(
            run_id, case_id, preserve_rendered_overlay=request.preserve_rendered_overlay
        )
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _case_response(case, execution)


def _deployment_payload(case, execution):
    content = {}
    if case and case.create_request.configuration_artifacts:
        try:
            content = json.loads(case.create_request.configuration_artifacts[0].content or "{}")
        except json.JSONDecodeError:
            content = {}
    model = content.get("model") if isinstance(content, dict) else {}
    decode = content.get("decode") if isinstance(content, dict) else {}
    runtime = content.get("runtime") if isinstance(content, dict) else {}
    manifest_ref = str(execution.artifact.manifest_ref or "") if execution else ""
    provider_ref = case.provider_ref if case else ""
    policy = case.create_request.deployment_policy.value if case else {}
    deployment_name = str((policy or {}).get("deployment_name") or "") or provider_ref
    backend = (
        "sglang"
        if "sglang" in manifest_ref or "sglang" in provider_ref
        else "vllm"
        if "vllm" in manifest_ref or provider_ref == "optimized-baseline"
        else None
    )
    return {
        "run_id": case.run_id if case else None,
        "case_id": case.id if case else None,
        "name": deployment_name or None,
        "status": case.status.value if case else None,
        "namespace": execution.namespace if execution else None,
        "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
        "forwarded_endpoint": execution.forwarded_endpoint if execution else None,
        "guide": provider_ref or None,
        "backend": backend,
        "model_name": model.get("name") if isinstance(model, dict) else None,
        "replicas": decode.get("replicaCount") if isinstance(decode, dict) else None,
        "tensor_parallel_size": decode.get("tensorParallelSize") if isinstance(decode, dict) else None,
        "image": runtime.get("image") if isinstance(runtime, dict) else None,
    }


def _case_response(case, execution):
    return {
        "case": case,
        "execution": execution,
        "deployment": _deployment_payload(case, execution),
    }