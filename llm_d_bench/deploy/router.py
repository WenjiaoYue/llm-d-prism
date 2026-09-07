"""HTTP API for local Configuration-driven deployment runs."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel

from llm_d_bench.utils.problems import problem
from llm_d_bench.deploy.application import deployment_run_manager
from llm_d_bench.deploy.contracts import (
    DeploymentCaseStatus,
    DeploymentMetadataUpdateRequest,
    DeploymentRunCreateRequest,
    DeploymentRunStatus,
    DeploymentStatus,
)
from llm_d_bench.deploy.endpoint import DeploymentEndpointResolutionError
from llm_d_bench.deploy.executions import (
    DeploymentExecutionConflictError,
    DeploymentExecutionNotFoundError,
    delete_execution as delete_execution_record,
    ensure_execution_endpoint,
    find_execution_context,
    list_execution_contexts,
    serving_metadata,
    update_execution_metadata,
)
from llm_d_bench.utils.kubernetes import PortForwardError
from llm_d_bench.deploy.standard_kubernetes_service import (
    StandardKubernetesServiceRequest,
    build_standard_kubernetes_service_configuration,
)

router = APIRouter(prefix="/api/v1/deployments", tags=["deployments"])
_store = deployment_run_manager.store
_refresh_task: asyncio.Task[None] | None = None
logger = logging.getLogger(__name__)


class CleanCaseRequest(BaseModel):
    preserve_rendered_overlay: bool = False


class RebindClusterSessionRequest(BaseModel):
    cluster_session_id: str


class RestartCaseRequest(BaseModel):
    model_token: str | None = None


def _ready_model_cache_entry_exists(entries, model: str) -> bool:
    expected = model.strip().lower()
    for entry in entries:
        source = getattr(entry, "source", None)
        huggingface = getattr(source, "huggingface", None)
        repo_id = str(getattr(huggingface, "repo_id", "") or "").strip().lower()
        if repo_id == expected and getattr(entry, "status", "") == "ready":
            return True
    return False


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


@router.post("/standard-vllm-runs")
async def create_standard_kubernetes_service_run(request: StandardKubernetesServiceRequest):
    """Create the current vLLM implementation of a Standard service run."""
    try:
        if request.storage_type == "model-cache":
            from llm_d_bench.cluster.sessions import require_active_session
            from llm_d_bench.model_cache.service import default_service as model_cache_service
            from llm_d_bench.storage.contracts import StorageVolumeKind, StorageVolumePurpose
            from llm_d_bench.storage.service import get_ready_volume

            session = require_active_session(request.cluster_session_id)
            volume = await get_ready_volume(request.storage_volume_id, cluster_id=session.server_id)
            if StorageVolumePurpose.MODEL_CACHE not in volume.purposes:
                raise ValueError("selected storage volume is not designated for model cache use")
            if volume.kind == StorageVolumeKind.DYNAMIC_PVC:
                raise ValueError("model-cache storage for deployments cannot use dynamic-pvc volumes")
            entries = await model_cache_service().list(
                cluster_id=session.server_id,
                storage_volume_id=request.storage_volume_id,
            )
            if not _ready_model_cache_entry_exists(entries, request.model):
                raise ValueError("selected model is not ready in the selected model cache storage")
        configuration = build_standard_kubernetes_service_configuration(request)
        return await deployment_run_manager.start_run(DeploymentRunCreateRequest(
            configurations=[configuration],
            provenance={
                "deployment_source": {"kind": "standard-kubernetes-service"},
                "cluster_session_id": request.cluster_session_id,
                "deployment_name": request.deployment_name,
                "description": request.description.strip(),
                "model_market": {
                    "deployment_name": request.deployment_name,
                    "description": request.description.strip(),
                },
            },
        ))
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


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
    statuses: Annotated[list[DeploymentStatus] | None, Query()] = None,
    cluster_id: str = "",
    query: str = "",
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
):
    """List deployment executions without creating endpoint port-forwards."""
    contexts = list_execution_contexts(
        status=status,
        statuses=statuses,
        cluster_id=cluster_id,
        query=query,
        limit=limit,
    )
    return {"items": [context.api_payload() for context in contexts]}


@router.get("/executions/{execution_id}")
async def get_execution(execution_id: str):
    """Return one deployment execution keyed by its own id."""
    context = find_execution_context(execution_id)
    if context is None:
        raise HTTPException(status_code=404, detail="deployment execution not found")
    return context.api_payload()


def _resolve_execution_cluster_id(context) -> str | None:
    if context.cluster_id:
        return context.cluster_id
    if context.cluster_session_id:
        from llm_d_bench.cluster import sessions
        session = sessions.get_session(context.cluster_session_id)
        if session:
            return session.server_id
    return None


@router.get("/executions/{execution_id}/pods")
async def get_execution_pods(execution_id: str):
    """Return status and metadata for all pods running in the deployment's namespace."""
    context = find_execution_context(execution_id)
    if context is None:
        return {"execution_id": execution_id, "namespace": None, "pods": [], "error": "Deployment initializing..."}
    if not context.namespace:
        return {"execution_id": execution_id, "namespace": None, "pods": []}

    cluster_id = _resolve_execution_cluster_id(context)
    from llm_d_bench.utils.kubernetes import run_kubectl

    try:
        result = await run_kubectl(
            ["get", "pods", "--namespace", context.namespace, "-o", "json"],
            cluster_id=cluster_id,
            timeout=15,
        )
    except (FileNotFoundError, TimeoutError) as error:
        return {"execution_id": execution_id, "namespace": context.namespace, "pods": [], "error": str(error)}

    if result.returncode != 0:
        return {
            "execution_id": execution_id,
            "namespace": context.namespace,
            "pods": [],
            "error": (result.stderr or result.stdout or "kubectl get pods failed").strip(),
        }

    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        return {"execution_id": execution_id, "namespace": context.namespace, "pods": [], "error": "invalid JSON"}

    items = payload.get("items") or []
    pods = []
    for item in items:
        metadata = item.get("metadata") or {}
        status = item.get("status") or {}
        spec = item.get("spec") or {}
        conditions = status.get("conditions") or []
        container_statuses = status.get("containerStatuses") or status.get("container_statuses") or []
        init_statuses = status.get("initContainerStatuses") or []

        ready = any(c.get("type") == "Ready" and c.get("status") == "True" for c in conditions)

        restarts = sum(cs.get("restartCount", 0) for cs in container_statuses) + sum(
            cs.get("restartCount", 0) for cs in init_statuses
        )

        status_reason = status.get("phase", "Unknown")
        for cs in container_statuses + init_statuses:
            state = cs.get("state") or {}
            if "waiting" in state:
                status_reason = state["waiting"].get("reason") or status_reason
            elif "terminated" in state and state["terminated"].get("reason"):
                status_reason = state["terminated"].get("reason")

        containers = []
        for cs in container_statuses:
            c_state = "running" if "running" in cs.get("state", {}) else "waiting" if "waiting" in cs.get("state", {}) else "terminated" if "terminated" in cs.get("state", {}) else "unknown"
            containers.append({
                "name": cs.get("name"),
                "image": cs.get("image"),
                "ready": bool(cs.get("ready")),
                "restart_count": cs.get("restartCount", 0),
                "state": c_state,
            })

        pods.append({
            "name": metadata.get("name"),
            "namespace": metadata.get("namespace"),
            "phase": status.get("phase", "Unknown"),
            "ready": ready,
            "pod_ip": status.get("podIP"),
            "node_name": spec.get("nodeName"),
            "restarts": restarts,
            "status_reason": status_reason,
            "containers": containers,
            "creation_timestamp": metadata.get("creationTimestamp"),
        })

    return {
        "execution_id": execution_id,
        "namespace": context.namespace,
        "pods": pods,
    }


@router.get("/executions/{execution_id}/pods/{pod_name}/logs")
async def get_execution_pod_logs(
    execution_id: str,
    pod_name: str,
    container: str | None = None,
    tail: int = Query(default=200, ge=1, le=2000),
    previous: bool = False,
):
    """Return logs for a specific pod or container within the deployment's namespace."""
    context = find_execution_context(execution_id)
    if context is None:
        raise HTTPException(status_code=404, detail="deployment execution not found")
    if not context.namespace:
        raise HTTPException(status_code=422, detail="deployment has no namespace")

    cluster_id = _resolve_execution_cluster_id(context)
    from llm_d_bench.utils.kubernetes import run_kubectl

    cmd = ["logs", pod_name, "--namespace", context.namespace, f"--tail={tail}"]
    if container:
        cmd.append(f"--container={container}")
    if previous:
        cmd.append("--previous")

    try:
        result = await run_kubectl(cmd, cluster_id=cluster_id, timeout=20)
    except (FileNotFoundError, TimeoutError) as error:
        raise HTTPException(status_code=502, detail=str(error)) from error

    logs = (result.stdout if result.returncode == 0 else result.stderr or result.stdout or "").strip()
    return {
        "execution_id": execution_id,
        "namespace": context.namespace,
        "pod_name": pod_name,
        "container": container,
        "logs": logs,
        "success": result.returncode == 0,
    }


@router.patch("/executions/{execution_id}")
async def patch_execution(execution_id: str, request: DeploymentMetadataUpdateRequest):
    """Update a deployment's descriptive metadata; runtime facts stay immutable."""
    try:
        context = await update_execution_metadata(execution_id, request)
    except DeploymentExecutionNotFoundError as error:
        return problem(404, "Deployment not found", str(error), "deployment_not_found")
    logger.info(
        "event=deployment_metadata_updated execution_id=%s fields=%s",
        execution_id,
        ",".join(
            name
            for name, value in (
                ("display_name", request.display_name),
                ("description", request.description),
            )
            if value is not None
        ),
    )
    return context.api_payload()


@router.delete("/executions/{execution_id}", status_code=204)
async def delete_execution(execution_id: str, delete_namespace: bool = True):
    """Remove a deployment's Prism records, optionally cleaning its cluster resources."""
    logger.info(
        "event=deployment_delete_started execution_id=%s delete_namespace=%s",
        execution_id,
        delete_namespace,
    )
    try:
        await delete_execution_record(execution_id, delete_namespace=delete_namespace)
    except DeploymentExecutionNotFoundError as error:
        return problem(404, "Deployment not found", str(error), "deployment_not_found")
    except DeploymentExecutionConflictError as error:
        logger.info(
            "event=deployment_delete_blocked execution_id=%s code=%s", execution_id, error.code
        )
        return problem(409, "Deployment cannot be deleted", str(error), error.code)
    except PortForwardError as error:
        logger.warning(
            "event=deployment_delete_cleanup_failed execution_id=%s error=%s", execution_id, error
        )
        return problem(502, "Deployment cleanup failed", str(error), "deployment_cleanup_failed")
    logger.info("event=deployment_deleted execution_id=%s", execution_id)
    return Response(status_code=204)


@router.post("/executions/{execution_id}/endpoint")
async def connect_execution_endpoint(execution_id: str):
    """Port-forward a deployment execution's endpoint and return a reachable URL."""
    try:
        resolved = await ensure_execution_endpoint(execution_id)
    except DeploymentExecutionNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except DeploymentEndpointResolutionError as error:
        status_code = 422 if "missing namespace" in str(error) else 404
        raise HTTPException(status_code=status_code, detail=str(error)) from error
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except PortForwardError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error

    return {
        "success": True,
        "execution_id": execution_id,
        "id": resolved.forward_id,
        "local_port": resolved.local_port,
        "endpoint": resolved.endpoint,
        "forwarded_endpoint": resolved.endpoint,
        "namespace": resolved.namespace,
        "service": resolved.service,
        "remote_port": resolved.remote_port,
    }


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
async def restart_case(run_id: str, case_id: str, request: RestartCaseRequest):
    try:
        case = await deployment_run_manager.worker_for_run(run_id).restart_case(
            run_id, case_id, model_token=(request.model_token or "").strip() or None
        )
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
    serving = serving_metadata(case, execution)
    return {
        "run_id": case.run_id if case else None,
        "case_id": case.id if case else None,
        "execution_id": case.execution_id if case else None,
        "name": serving["name"],
        "display_name": execution.metadata.display_name if execution else "",
        "description": execution.metadata.description if execution else "",
        "status": case.status.value if case else None,
        "namespace": execution.namespace if execution else None,
        "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
        "forwarded_endpoint": execution.forwarded_endpoint if execution else None,
        "guide": serving["guide"],
        "backend": serving["backend"],
        "model_name": serving["model_name"],
        "replicas": serving["replicas"],
        "tensor_parallel_size": serving["tensor_parallel_size"],
        "image": serving["image"],
    }


def _case_response(case, execution):
    return {
        "case": case,
        "execution": execution,
        "deployment": _deployment_payload(case, execution),
    }