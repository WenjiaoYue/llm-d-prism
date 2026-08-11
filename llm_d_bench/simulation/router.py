"""FastAPI routes for Prism's Simulation dashboard."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlparse

from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .backends import (
    completion_timeline_from_artifacts,
    get_backend,
    latency_timelines_from_artifacts,
    list_backends,
    live_summary_from_artifacts,
    rate_timelines_from_artifacts,
    response_code_issues_from_artifacts,
    status_code_breakdown_from_artifacts,
)
from .endpoints import discover_models
from .errors import SimulationConfigurationError, SimulationResultParseError
from .service import (
    create_task,
    delete_task,
    list_tasks,
    load_task,
    rerun_task,
    resume_queued_tasks,
    save_task,
    shutdown_service,
    stop_task,
)
from .traces import (
    download_trace_preset,
    get_trace_timeline,
    list_trace_presets,
    trace_root,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/simulation", tags=["simulation"])


class CreateTaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = "Trace simulation"
    description: str = ""
    scenario: Literal["chat", "api-calling", "coding"]
    backend: Literal["aiperf", "trace-replayer"] = "trace-replayer"
    endpoint_mode: Literal["external", "in-cluster"] = "external"
    endpoint_namespace: str | None = None
    endpoint_service: str | None = None
    endpoint_url: str
    model_name: str = Field(min_length=1)
    trace_dataset: str = Field(min_length=1)
    trace_path: str = Field(min_length=1)
    duration_seconds: int = Field(default=60, ge=1)
    scale_factor: float = Field(default=1, gt=0)
    trace_start_seconds: float = Field(default=0, ge=0)
    trace_end_seconds: float | None = Field(default=None, gt=0)
    trace_timeout_seconds: int = Field(default=3600, ge=1)
    fixed_schedule: bool = True
    stream: bool = True
    backend_options: dict[str, Any] = Field(default_factory=dict)

    @field_validator("endpoint_url")
    @classmethod
    def validate_endpoint_url(cls, value: str) -> str:
        parsed = urlparse(value)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("Input should be a valid HTTP or HTTPS URL")
        return value


class DownloadRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    preset: str = Field(min_length=1)
    force: bool = False


class ModelDiscoveryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    endpoint_url: str = Field(min_length=1, max_length=2000)


@router.get("/backends")
async def backends_catalog() -> dict:
    return {"backends": list_backends()}


@router.post("/models/discover")
async def endpoint_models(request: ModelDiscoveryRequest) -> dict:
    try:
        return await discover_models(request.endpoint_url)
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@router.get("/scenarios")
async def scenarios_catalog() -> dict:
    scenarios: dict[str, dict] = {}
    for backend in list_backends():
        for scenario in backend["scenarios"]:
            current = scenarios.get(scenario["name"], {})
            supported = list(dict.fromkeys([*current.get("supported_backends", []), backend["name"]]))
            scenarios[scenario["name"]] = {**scenario, "supported_backends": supported}
    return {"scenarios": list(scenarios.values())}


@router.get("/trace-datasets")
async def trace_datasets_catalog() -> dict:
    backends = list_backends()
    presets = []
    for preset in list_trace_presets():
        supported = [
            backend["name"]
            for backend in backends
            if backend["name"] in preset["supported_backends"]
            and any(scenario["name"] == preset["scenario"] for scenario in backend["scenarios"])
            and preset["trace_format"] in backend["capabilities"].get("trace_formats", [])
        ]
        presets.append({**preset, "supported_backends": supported})
    return {"data_dir": str(trace_root()), "presets": presets}


@router.post("/trace-datasets/download")
async def download_trace_dataset(request: DownloadRequest) -> dict:
    try:
        return await download_trace_preset(request.preset, request.force)
    except SimulationConfigurationError as error:
        code = 429 if "maximum number of concurrent trace downloads" in str(error) else 400
        raise HTTPException(status_code=code, detail=str(error)) from error
    except (ValueError, OSError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error


@router.get("/trace-datasets/{dataset_name}/timeline")
async def trace_dataset_timeline(
    dataset_name: str,
    bins: int = Query(default=800, ge=50, le=2000),
) -> dict:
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
    task_status: Literal["queued", "running", "completed", "failed", "cancelled"] | None = Query(
        default=None, alias="status"
    ),
    scenario: Literal["chat", "api-calling", "coding"] | None = None,
    search: str | None = Query(default=None, max_length=200),
    backend: Literal["aiperf", "trace-replayer"] | None = None,
    model: str | None = Query(default=None, max_length=200),
    dataset: str | None = Query(default=None, max_length=200),
    trace_format: Literal[
        "mooncake_trace",
        "bailian_trace",
        "baseten_trace",
        "burst_gpt_trace",
        "weka_public_dataset",
    ]
    | None = None,
    endpoint: str | None = Query(default=None, max_length=500),
    created_after: datetime | None = None,
    created_before: datetime | None = None,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=10, ge=1, le=100),
) -> dict:
    if search is not None:
        search = search.strip()
        if not search:
            raise HTTPException(status_code=422, detail="search: String must contain at least 1 character")
    try:
        return await list_tasks(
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
    except Exception as error:
        logger.exception("Unable to list simulation tasks")
        raise HTTPException(status_code=500, detail="Unable to list simulation tasks") from error


@router.post("/tasks", status_code=status.HTTP_202_ACCEPTED)
async def create_simulation_task(request: CreateTaskRequest) -> dict:
    try:
        task = await create_task(request.model_dump())
        return {"task_id": task["id"], "status": "queued", "task": task}
    except SimulationConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to create simulation task")
        raise HTTPException(status_code=500, detail="Unable to create simulation task") from error


@router.get("/tasks/{task_id}")
async def simulation_task(task_id: str) -> dict:
    task = await load_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Simulation task not found")
    result = task.get("result")
    if isinstance(result, dict) and not result.get("backend_version"):
        backend_name = result.get("backend") or task.get("simulation", {}).get("backend")
        if backend_name:
            descriptor = get_backend(backend_name).descriptor()
            if descriptor.get("version"):
                result["backend_version"] = descriptor["version"]
                await save_task(task)
    if task.get("status") == "running":
        response = copy.deepcopy(task)
        response["live_summary"] = await asyncio.to_thread(live_summary_from_artifacts, task)
        return response
    summary = task.get("result", {}).get("summary") if task.get("result") else None
    timeline = summary.get("completion_timeline") if isinstance(summary, dict) else None
    needs_timeline = not isinstance(timeline, list) or (
        bool(timeline)
        and (
            "arrived_requests" not in timeline[0]
            or "successful_requests" not in timeline[0]
            or "failed_requests" not in timeline[0]
        )
    )
    if isinstance(summary, dict) and needs_timeline:
        try:
            summary["completion_timeline"] = await asyncio.to_thread(completion_timeline_from_artifacts, task)
            await save_task(task)
        except SimulationResultParseError:
            logger.warning(
                "Unable to derive completion timeline for task %s",
                task_id,
                exc_info=True,
            )
    if isinstance(summary, dict) and (
        "latency_timeline" not in summary or "ttft_timeline" not in summary or "tpot_timeline" not in summary
    ):
        try:
            summary.update(await asyncio.to_thread(latency_timelines_from_artifacts, task))
            await save_task(task)
        except SimulationResultParseError:
            logger.warning(
                "Unable to derive latency timeline for task %s",
                task_id,
                exc_info=True,
            )
    throughput_timeline = summary.get("throughput_timeline") if isinstance(summary, dict) else None
    needs_rate_timelines = (
        (
            not isinstance(throughput_timeline, list)
            or (bool(throughput_timeline) and "request_arrival_rps" not in throughput_timeline[0])
            or "error_timeline" not in summary
        )
        if isinstance(summary, dict)
        else False
    )
    if isinstance(summary, dict) and needs_rate_timelines:
        try:
            throughput_timeline, error_timeline = await asyncio.to_thread(rate_timelines_from_artifacts, task)
            summary["throughput_timeline"] = throughput_timeline
            summary["error_timeline"] = error_timeline
            await save_task(task)
        except SimulationResultParseError:
            logger.warning(
                "Unable to derive throughput and error timelines for task %s",
                task_id,
                exc_info=True,
            )
    if isinstance(summary, dict) and "status_code_breakdown" not in summary:
        try:
            summary["status_code_breakdown"] = await asyncio.to_thread(status_code_breakdown_from_artifacts, task)
            await save_task(task)
        except SimulationResultParseError:
            logger.warning(
                "Unable to derive response status breakdown for task %s",
                task_id,
                exc_info=True,
            )
    return task


@router.get("/tasks/{task_id}/response-code-issues")
async def simulation_response_code_issues(
    task_id: str,
    status_code: str = Query(min_length=3, max_length=7),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
) -> dict:
    task = await load_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Simulation task not found")
    if status_code == "unknown":
        parsed_status_code = None
    else:
        try:
            parsed_status_code = int(status_code)
        except ValueError as error:
            raise HTTPException(status_code=422, detail="Invalid response status code") from error
        if not 100 <= parsed_status_code <= 599:
            raise HTTPException(status_code=422, detail="Invalid response status code")
    result = await asyncio.to_thread(
        response_code_issues_from_artifacts,
        task,
        parsed_status_code,
        offset=offset,
        limit=limit,
        tolerate_incomplete=task.get("status") == "running",
    )
    return {
        "task_id": task_id,
        "status_code": parsed_status_code,
        **result,
    }


@router.post("/tasks/{task_id}/stop")
async def stop_simulation_task(task_id: str) -> dict:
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
async def rerun_simulation_task(task_id: str) -> dict:
    try:
        task = await rerun_task(task_id)
        return {"task_id": task["id"], "status": "queued", "task": task}
    except SimulationConfigurationError as error:
        code = 404 if str(error) == "Simulation task not found" else 400
        raise HTTPException(status_code=code, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to rerun simulation task %s", task_id)
        raise HTTPException(status_code=500, detail="Unable to rerun simulation task") from error


@router.delete("/tasks/{task_id}")
async def delete_simulation_task(task_id: str) -> dict:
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
