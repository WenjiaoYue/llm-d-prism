"""FastAPI routes for Prism's Simulation dashboard."""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query, status

from .backends import list_backends, list_scenarios
from .endpoints import discover_models
from .errors import SimulationConfigurationError
from llm_d_bench.cluster import require_active_session
from .models import (
    BackendName,
    ModelDiscoveryRequest,
    SimulationScenario,
    SimulationTask,
    SimulationTaskCreateRequest,
    SimulationTaskListPage,
    SimulationTaskRerunRequest,
    SimulationTaskStatus,
    TraceDatasetDownloadRequest,
    TraceFormat,
)
from .service import (
    create_task,
    delete_task,
    get_response_code_issues,
    get_task,
    list_tasks,
    rerun_task,
    resume_queued_tasks,
    shutdown_service,
    stop_task,
    task_root,
)
from .traces import (
    BaseTrace,
    get_trace_timeline,
    trace_registry,
)
from llm_d_bench.utils.downloads import ensure_within_root, file_download_response

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/simulation", tags=["simulation"])

# Previous router-local names remain importable without duplicating their schemas.
CreateTaskRequest = SimulationTaskCreateRequest
DownloadRequest = TraceDatasetDownloadRequest


def _task_json(task: SimulationTask) -> dict[str, Any]:
    exclude = {"live_summary"} if task.live_summary is None else None
    return task.model_dump(mode="json", exclude=exclude)


def _task_page_json(page: SimulationTaskListPage) -> dict[str, Any]:
    return {
        "tasks": [_task_json(task) for task in page.tasks],
        "total": page.total,
        "offset": page.offset,
        "limit": page.limit,
        "counts": page.counts,
        "facets": page.facets,
    }


@router.get("/backends")
async def backends_catalog() -> dict[str, Any]:
    return {"backends": [backend.model_dump(mode="json") for backend in list_backends()]}


@router.post("/models/discover")
async def endpoint_models(request: ModelDiscoveryRequest) -> dict[str, Any]:
    try:
        return await discover_models(request.endpoint_url)
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@router.get("/scenarios")
async def scenarios_catalog() -> dict[str, Any]:
    return {"scenarios": [scenario.model_dump(mode="json") for scenario in list_scenarios()]}


@router.get("/trace-datasets")
async def trace_datasets_catalog() -> dict[str, Any]:
    backends = list_backends()
    datasets = []
    for dataset in trace_registry.list():
        supported = [
            backend.name
            for backend in backends
            if any(scenario.name == dataset["scenario"] for scenario in backend.scenarios)
            and dataset["trace_format"] in backend.capabilities.get("trace_formats", [])
        ]
        datasets.append({**dataset, "supported_backends": supported})
    return {"data_dir": str(BaseTrace.trace_root()), "datasets": datasets}


@router.post("/trace-datasets/download")
async def download_trace_dataset(request: TraceDatasetDownloadRequest) -> dict[str, Any]:
    try:
        return await BaseTrace.download(request.dataset, request.force)
    except SimulationConfigurationError as error:
        code = 429 if "maximum number of concurrent trace downloads" in str(error) else 400
        raise HTTPException(status_code=code, detail=str(error)) from error
    except (ValueError, OSError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@router.get("/trace-datasets/{dataset_name}/timeline")
async def trace_dataset_timeline(
    dataset_name: str,
    bins: int = Query(default=800, ge=50, le=2000),
) -> dict[str, Any]:
    try:
        return await get_trace_timeline(dataset_name, bins)
    except KeyError as error:
        raise HTTPException(status_code=404, detail=error.args[0]) from error
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    except (OSError, ValueError, json.JSONDecodeError) as error:
        logger.exception("Unable to build trace timeline for %s", dataset_name)
        raise HTTPException(status_code=500, detail="Unable to build trace timeline") from error


@router.get("/tasks")
async def tasks_catalog(
    task_status: Annotated[SimulationTaskStatus | None, Query(alias="status")] = None,
    scenario: SimulationScenario | None = None,
    search: str | None = Query(default=None, max_length=200),
    backend: BackendName | None = None,
    model: str | None = Query(default=None, max_length=200),
    dataset: str | None = Query(default=None, max_length=200),
    trace_format: TraceFormat | None = None,
    endpoint: str | None = Query(default=None, max_length=500),
    created_after: datetime | None = None,
    created_before: datetime | None = None,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=10, ge=1, le=100),
) -> dict[str, Any]:
    if search is not None:
        search = search.strip()
        if not search:
            raise HTTPException(status_code=422, detail="search: String must contain at least 1 character")
    try:
        page = await list_tasks(
            status=task_status,
            scenario=scenario,
            search=search,
            backend=backend,
            model=model,
            dataset=dataset,
            trace_format=trace_format,
            endpoint=endpoint,
            created_after=created_after.isoformat() if created_after else None,
            created_before=created_before.isoformat() if created_before else None,
            offset=offset,
            limit=limit,
        )
        return _task_page_json(page)
    except Exception as error:
        logger.exception("Unable to list simulation tasks")
        raise HTTPException(status_code=500, detail="Unable to list simulation tasks") from error


@router.post("/tasks", status_code=status.HTTP_202_ACCEPTED)
async def create_simulation_task(request: SimulationTaskCreateRequest) -> dict[str, Any]:
    try:
        if request.cluster_session_id:
            require_active_session(request.cluster_session_id)
        task = await create_task(request)
        return {"task_id": task.id, "status": "queued", "task": _task_json(task)}
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to create simulation task")
        raise HTTPException(status_code=500, detail="Unable to create simulation task") from error


@router.get("/tasks/{task_id}")
async def simulation_task(task_id: str) -> dict[str, Any]:
    task = await get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Simulation task not found")
    return _task_json(task)


@router.get("/tasks/{task_id}/artifacts/{kind}")
async def download_simulation_artifact(task_id: str, kind: str):
    """Stream a task artifact as an attachment without exposing its filesystem path."""
    task = await get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Simulation task not found")
    if task.result is None:
        raise HTTPException(status_code=404, detail="Task has no artifacts yet")
    match = next((artifact for artifact in task.result.artifacts if artifact.kind == kind), None)
    if match is None:
        raise HTTPException(status_code=404, detail="Artifact not found")
    try:
        safe_path = ensure_within_root(match.path, task_root())
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    if not safe_path.is_file():
        raise HTTPException(status_code=404, detail="Artifact file is missing")
    return file_download_response(safe_path, media_type=match.media_type)


@router.get("/tasks/{task_id}/response-code-issues")
async def simulation_response_code_issues(
    task_id: str,
    status_code: str = Query(min_length=3, max_length=7),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
) -> dict[str, Any]:
    if status_code == "unknown":
        parsed_status_code = None
    else:
        try:
            parsed_status_code = int(status_code)
        except ValueError as error:
            raise HTTPException(status_code=422, detail="Invalid response status code") from error
        if not 100 <= parsed_status_code <= 599:
            raise HTTPException(status_code=422, detail="Invalid response status code")
    try:
        page = await get_response_code_issues(
            task_id,
            parsed_status_code,
            offset=offset,
            limit=limit,
        )
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return page.model_dump(mode="json", by_alias=True)


@router.post("/tasks/{task_id}/stop")
async def stop_simulation_task(task_id: str) -> dict[str, str]:
    try:
        await stop_task(task_id)
        return {"task_id": task_id, "status": "cancelling"}
    except SimulationConfigurationError as error:
        code = 404 if str(error) == "Simulation task not found" else 400
        raise HTTPException(status_code=code, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to stop simulation task")
        raise HTTPException(status_code=500, detail="Unable to stop simulation task") from error


@router.post("/tasks/{task_id}/rerun", status_code=status.HTTP_202_ACCEPTED)
async def rerun_simulation_task(
    task_id: str,
    request: SimulationTaskRerunRequest | None = None,
) -> dict[str, Any]:
    try:
        task = await rerun_task(task_id, override=request)
        return {"task_id": task.id, "status": "queued", "task": _task_json(task)}
    except SimulationConfigurationError as error:
        code = 404 if str(error) == "Simulation task not found" else 400
        raise HTTPException(status_code=code, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to rerun simulation task %s", task_id)
        raise HTTPException(status_code=500, detail="Unable to rerun simulation task") from error


@router.delete("/tasks/{task_id}")
async def delete_simulation_task(task_id: str) -> dict[str, str]:
    try:
        await delete_task(task_id)
        return {"task_id": task_id, "status": "deleted"}
    except SimulationConfigurationError as error:
        code = 404 if str(error) == "Simulation task not found" else 409
        raise HTTPException(status_code=code, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to delete simulation task")
        raise HTTPException(status_code=500, detail="Unable to delete simulation task") from error


router.add_event_handler("shutdown", shutdown_service)
router.add_event_handler("startup", resume_queued_tasks)
