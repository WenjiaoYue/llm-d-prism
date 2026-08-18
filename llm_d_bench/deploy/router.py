"""HTTP API for local Configuration-driven deployment runs."""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from llm_d_bench.deploy.contracts import DeploymentRunCreateRequest
from llm_d_bench.deploy.plan_service import DeploymentPlanService
from llm_d_bench.deploy.run_store import JsonDeploymentRunStore
from llm_d_bench.deploy.runtime.composition import (
    RuntimeConfigurationError,
    build_deployment_service_from_environment,
    resolve_deployment_source,
)
from llm_d_bench.deploy.worker import DeploymentRunWorker

router = APIRouter(prefix="/api/v1/deployments", tags=["deployments"])
_store = JsonDeploymentRunStore()
_worker: DeploymentRunWorker | None = None
_refresh_task: asyncio.Task[None] | None = None


class CleanCaseRequest(BaseModel):
    preserve_rendered_overlay: bool = False


def _deployment_worker(run=None) -> DeploymentRunWorker:
    global _worker
    source = run.provenance.get("deployment_source") if run else None
    resolved_repository = source.get("resolved_repository") if isinstance(source, dict) else None
    if not resolved_repository:
        if _worker is not None:
            return _worker
        configured = build_deployment_service_from_environment()
        if configured is None:
            raise RuntimeConfigurationError("local Deploy runtime is disabled")
        service, _catalog = configured
        _worker = DeploymentRunWorker(_store, service)
        return _worker
    configured = build_deployment_service_from_environment({"LLM_D_ROOT": str(resolved_repository)})
    if configured is None:
        raise RuntimeConfigurationError("local Deploy runtime is disabled")
    service, _catalog = configured
    return DeploymentRunWorker(_store, service)


def _worker_for_run(run_id: str) -> DeploymentRunWorker:
    run = _store.get_run(run_id)
    if run is None:
        raise ValueError("deployment run not found")
    return _deployment_worker(run)


async def _refresh_deployment_records() -> None:
    while True:
        await asyncio.sleep(300)
        refreshes = [_worker_for_run(run.id).refresh_run_executions(run.id) for run in _store.list_runs()]
        if refreshes:
            await asyncio.gather(*refreshes, return_exceptions=True)


@router.on_event("startup")
async def start_deployment_record_refresh() -> None:
    global _refresh_task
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
        deployment_source = request.provenance.get("deployment_source")
        if deployment_source is not None and not isinstance(deployment_source, dict):
            raise ValueError("provenance.deployment_source must be an object")
        request.provenance["deployment_source"] = resolve_deployment_source(deployment_source)
        run = DeploymentPlanService(_store).create_run(request)
        worker = _deployment_worker(run)
    except (RuntimeConfigurationError, ValueError) as error:
        raise HTTPException(status_code=503, detail=str(error)) from error
    asyncio.create_task(worker.execute_run(run.id))
    return run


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


@router.get("/runs/{run_id}")
async def get_run(run_id: str):
    run = _store.get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="deployment run not found")
    return run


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
        execution = await _worker_for_run(run_id).refresh_case_execution(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return _case_response(_store.get_case(run_id, case_id), execution)


@router.post("/runs/{run_id}/cases/{case_id}/stop")
async def stop_case(run_id: str, case_id: str):
    try:
        case, execution = await _worker_for_run(run_id).stop_case(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _case_response(case, execution)


@router.post("/runs/{run_id}/cases/{case_id}/restart")
async def restart_case(run_id: str, case_id: str):
    try:
        case = await _worker_for_run(run_id).restart_case(run_id, case_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return {"case": case}


@router.post("/runs/{run_id}/cases/{case_id}/clean")
async def clean_case(run_id: str, case_id: str, request: CleanCaseRequest):
    try:
        case, execution = await _worker_for_run(run_id).clean_case(
            run_id, case_id, preserve_rendered_overlay=request.preserve_rendered_overlay
        )
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    return _case_response(case, execution)


def _case_response(case, execution):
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
    backend = (
        "sglang"
        if "sglang" in manifest_ref or "sglang" in provider_ref
        else "vllm"
        if "vllm" in manifest_ref or provider_ref == "optimized-baseline"
        else None
    )
    return {
        "case": case,
        "execution": execution,
        "deployment": {
            "run_id": case.run_id if case else None,
            "case_id": case.id if case else None,
            "status": case.status if case else None,
            "namespace": execution.namespace if execution else None,
            "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
            "guide": provider_ref or None,
            "backend": backend,
            "model_name": model.get("name") if isinstance(model, dict) else None,
            "replicas": decode.get("replicaCount") if isinstance(decode, dict) else None,
            "tensor_parallel_size": decode.get("tensorParallelSize") if isinstance(decode, dict) else None,
            "image": runtime.get("image") if isinstance(runtime, dict) else None,
        },
    }