"""Simulation task lifecycle and persistence."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import math
import os
import re
import shutil
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pydantic import ValidationError

from .backends import get_backend, list_backends, live_summary_from_artifacts
from .errors import SimulationCancelledError, SimulationConfigurationError, SimulationError
from .models import TaskModel
from .process import RunContext
from .timeline import validate_trace_range
from .traces import TRACE_PRESETS, resolve_trace_path

logger = logging.getLogger(__name__)
TASK_ID_PATTERN = re.compile(r"^[0-9a-f]{8}$")

tasks: dict[str, dict] = {}
controllers: dict[str, asyncio.Event] = {}
runners: dict[str, asyncio.Task] = {}
save_locks: dict[str, asyncio.Lock] = {}
save_jobs: dict[str, set[asyncio.Task]] = {}
pending_creates = 0
create_lock: asyncio.Lock | None = None
run_semaphore: asyncio.Semaphore | None = None
service_instance_id = str(uuid.uuid4())


def _now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _positive_environment(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, str(default)))
    except ValueError:
        return default
    return value if value > 0 else default


def task_root() -> Path:
    configured = os.environ.get("SIMULATION_TASK_ROOT", str(Path.home() / ".llm-d-prism" / "simulations"))
    return Path(configured).expanduser().resolve()


def _get_create_lock() -> asyncio.Lock:
    global create_lock
    if create_lock is None:
        create_lock = asyncio.Lock()
    return create_lock


def _get_run_semaphore() -> asyncio.Semaphore:
    global run_semaphore
    if run_semaphore is None:
        run_semaphore = asyncio.Semaphore(_positive_environment("SIMULATION_MAX_CONCURRENT_TASKS", 1))
    return run_semaphore


def _schedule_task(task: dict) -> None:
    task_id = task["id"]
    if task_id in runners or task["status"] != "queued":
        return

    async def runner() -> None:
        await asyncio.sleep(0)
        async with _get_run_semaphore():
            if task["status"] == "queued":
                await _run_task(task)

    running = asyncio.create_task(runner())
    runners[task_id] = running

    def completed(finished: asyncio.Task) -> None:
        if runners.get(task_id) is finished:
            runners.pop(task_id, None)

    running.add_done_callback(completed)


async def save_task(task: dict) -> None:
    lock = save_locks.setdefault(task["id"], asyncio.Lock())
    async with lock:
        directory = Path(task["task_dir"])
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / "task.json"
        temporary = Path(f"{target}.{uuid.uuid4()}.tmp")
        try:
            temporary.write_text(json.dumps(task, indent=2), encoding="utf-8")
            os.chmod(temporary, 0o600)
            os.replace(temporary, target)
        finally:
            temporary.unlink(missing_ok=True)


def _queue_save(task: dict) -> None:
    job = asyncio.create_task(save_task(task))
    jobs = save_jobs.setdefault(task["id"], set())
    jobs.add(job)

    def completed(finished: asyncio.Task) -> None:
        jobs.discard(finished)
        if not jobs:
            save_jobs.pop(task["id"], None)
        try:
            finished.result()
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.exception("Unable to save simulation task %s", task["id"])

    job.add_done_callback(completed)


async def _await_saves(task_id: str) -> None:
    while save_jobs.get(task_id):
        await asyncio.gather(*list(save_jobs[task_id]), return_exceptions=True)


async def load_task(task_id: str) -> dict | None:
    if not TASK_ID_PATTERN.fullmatch(task_id):
        return None
    active = tasks.get(task_id)
    if active is not None and task_id in runners:
        return active
    path = task_root() / task_id / "task.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        task = TaskModel.model_validate(raw).model_dump(mode="json")
    except FileNotFoundError:
        return None
    except (OSError, json.JSONDecodeError, ValidationError, ValueError):
        logger.exception("Unable to load simulation task %s: invalid task data", task_id)
        return None
    if task["id"] != task_id or Path(task["task_dir"]).resolve() != task_root() / task_id:
        logger.error("Unable to load simulation task %s: invalid task data", task_id)
        return None
    if task["status"] == "running" and task_id not in runners:
        task["status"] = "failed"
        task["progress_message"] = "Simulation interrupted by service restart"
        task["error_message"] = (
            "Simulation runner is no longer active"
            if task["owner_instance_id"] == service_instance_id
            else "Simulation belongs to a previous service instance"
        )
        task["completed_at"] = _now()
        await save_task(task)
    tasks[task_id] = task
    if task["status"] == "queued":
        _schedule_task(task)
    return task


async def resume_queued_tasks() -> None:
    """Restore persisted queued tasks in creation order after a service restart."""
    try:
        entries = [entry for entry in task_root().iterdir() if entry.is_dir() and TASK_ID_PATTERN.fullmatch(entry.name)]
    except FileNotFoundError:
        return

    def created_at(entry: Path) -> str:
        try:
            value = json.loads((entry / "task.json").read_text(encoding="utf-8"))
            return str(value.get("created_at", ""))
        except (OSError, json.JSONDecodeError):
            return ""

    for entry in sorted(entries, key=created_at):
        await load_task(entry.name)


async def list_tasks(
    *,
    status: str | None = None,
    scenario: str | None = None,
    search: str | None = None,
    backend: str | None = None,
    model: str | None = None,
    dataset: str | None = None,
    trace_format: str | None = None,
    endpoint: str | None = None,
    created_after: str | None = None,
    created_before: str | None = None,
    offset: int = 0,
    limit: int = 10,
) -> dict:
    try:
        entries = [entry for entry in task_root().iterdir() if entry.is_dir() and TASK_ID_PATTERN.fullmatch(entry.name)]
    except FileNotFoundError:
        return {
            "tasks": [],
            "total": 0,
            "offset": offset,
            "limit": limit,
            "counts": {
                "queued": 0,
                "running": 0,
                "completed": 0,
                "failed": 0,
                "cancelled": 0,
            },
            "facets": {
                "backends": [],
                "models": [],
                "datasets": [],
                "trace_formats": [],
                "endpoints": [],
            },
        }
    loaded = await asyncio.gather(*(load_task(entry.name) for entry in entries))
    valid = [task for task in loaded if task is not None]
    counts = {
        "queued": sum(task["status"] == "queued" for task in valid),
        "running": sum(task["status"] == "running" for task in valid),
        "completed": sum(task["status"] == "completed" for task in valid),
        "failed": sum(task["status"] == "failed" for task in valid),
        "cancelled": sum(task["status"] == "cancelled" for task in valid),
    }
    facets = {
        "backends": sorted({task["simulation"]["backend"] for task in valid}),
        "models": sorted({task["model_name"] for task in valid}),
        "datasets": sorted(
            {task["prompt"]["dataset"].get("name") for task in valid if task["prompt"]["dataset"].get("name")}
        ),
        "trace_formats": sorted({task["prompt"]["trace"]["format"] for task in valid}),
        "endpoints": sorted({task["endpoint_url"] for task in valid}),
    }

    def parse_timestamp(value: str) -> datetime:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)

    normalized_search = search.lower() if search else None
    normalized_endpoint = endpoint.lower() if endpoint else None
    after_timestamp = parse_timestamp(created_after) if created_after else None
    before_timestamp = parse_timestamp(created_before) if created_before else None

    def matches(task: dict) -> bool:
        if status and task["status"] != status:
            return False
        if scenario and task["scenario"] != scenario:
            return False
        if backend and task["simulation"]["backend"] != backend:
            return False
        if model and task["model_name"] != model:
            return False
        if dataset and task["prompt"]["dataset"].get("name") != dataset:
            return False
        if trace_format and task["prompt"]["trace"]["format"] != trace_format:
            return False
        if normalized_endpoint and normalized_endpoint not in task["endpoint_url"].lower():
            return False
        created = parse_timestamp(task["created_at"])
        if after_timestamp and created < after_timestamp:
            return False
        if before_timestamp and created > before_timestamp:
            return False
        if not normalized_search:
            return True
        values = [
            task["id"],
            task["name"],
            task["description"],
            task["model_name"],
            task["endpoint_url"],
            task["scenario"],
            task["simulation"]["backend"],
            task["prompt"]["trace"]["path"],
            task["prompt"]["trace"]["format"],
        ]
        return any(normalized_search in value.lower() for value in values)

    filtered = [task for task in valid if matches(task)]

    def sort_key(task: dict) -> tuple[float, str]:
        try:
            timestamp = datetime.fromisoformat(task["created_at"].replace("Z", "+00:00")).timestamp()
        except ValueError:
            timestamp = 0
        return timestamp, task["id"]

    filtered.sort(key=sort_key, reverse=True)
    summaries = []
    for task in filtered[offset : offset + limit]:
        summary = copy.deepcopy(task)
        summary["logs"] = []
        if summary["result"] is not None:
            summary["result"]["artifacts"] = []
            summary["result"]["per_request"] = []
            summary["result"]["backend_metrics"] = {}
        summaries.append(summary)
    live_tasks = [task for task in summaries if task["status"] == "running"]
    if live_tasks:
        live_summaries = await asyncio.gather(
            *(asyncio.to_thread(live_summary_from_artifacts, task) for task in live_tasks)
        )
        for task, live_summary in zip(live_tasks, live_summaries, strict=True):
            task["live_summary"] = live_summary
    return {
        "tasks": summaries,
        "total": len(filtered),
        "offset": offset,
        "limit": limit,
        "counts": counts,
        "facets": facets,
    }


async def create_task(input_data: dict[str, Any]) -> dict:
    global pending_creates
    async with _get_create_lock():
        pending_creates += 1
    try:
        descriptor = next(
            (candidate for candidate in list_backends() if candidate["name"] == input_data["backend"]),
            None,
        )
        if descriptor is None:
            raise SimulationConfigurationError(f"Unknown simulation backend '{input_data['backend']}'")
        preset = TRACE_PRESETS.get(input_data["trace_dataset"])
        if preset is None:
            raise SimulationConfigurationError(f"Unknown trace dataset '{input_data['trace_dataset']}'")
        if input_data["backend"] not in preset["supported_backends"]:
            raise SimulationConfigurationError(
                f"Backend '{input_data['backend']}' does not support dataset '{input_data['trace_dataset']}'"
            )
        if not any(item["name"] == input_data["scenario"] for item in descriptor["scenarios"]):
            raise SimulationConfigurationError(
                f"Backend '{input_data['backend']}' does not support scenario '{input_data['scenario']}'"
            )
        trace_formats = descriptor["capabilities"].get("trace_formats")
        if not isinstance(trace_formats, list) or preset["trace_format"] not in trace_formats:
            raise SimulationConfigurationError(
                f"Backend '{input_data['backend']}' does not support dataset '{input_data['trace_dataset']}'"
            )
        if preset["scenario"] != input_data["scenario"]:
            raise SimulationConfigurationError(
                f"Dataset '{input_data['trace_dataset']}' belongs to scenario '{preset['scenario']}'"
            )
        if preset.get("source_type") == "aiperf_public_dataset":
            if input_data["trace_path"] != preset["public_dataset"]:
                raise SimulationConfigurationError(
                    f"Dataset '{input_data['trace_dataset']}' does not match the selected public dataset"
                )
        elif Path(input_data["trace_path"]).name != preset["filename"]:
            raise SimulationConfigurationError(
                f"Dataset '{input_data['trace_dataset']}' does not match the selected trace file"
            )
        capabilities = descriptor["capabilities"]
        scale_factor = float(input_data["scale_factor"])
        format_capabilities = capabilities.get("trace_format_capabilities", {}).get(preset["trace_format"], {})
        supports_scale_factor = format_capabilities.get(
            "supports_scale_factor",
            preset["trace_format"] in capabilities.get("scale_factor_trace_formats", []),
        )
        if scale_factor != 1 and not supports_scale_factor:
            raise SimulationConfigurationError(
                f"Backend '{input_data['backend']}' does not support scale_factor for {preset['trace_format']} datasets"
            )
        range_start = float(input_data.get("trace_start_seconds", 0))
        range_end = input_data.get("trace_end_seconds")
        supports_trace_range = format_capabilities.get(
            "supports_trace_range",
            capabilities.get("supports_trace_range", False),
        )
        trace_range_mode = format_capabilities.get(
            "trace_range_mode",
            "start_end" if supports_trace_range else "none",
        )
        if not supports_trace_range:
            if range_start != 0 or range_end is not None:
                raise SimulationConfigurationError(
                    f"Backend '{input_data['backend']}' does not support trace start/end ranges"
                )
        elif trace_range_mode == "duration" and range_start != 0:
            raise SimulationConfigurationError(
                f"Backend '{input_data['backend']}' requires trace_start_seconds to be 0"
            )
        elif range_end is None and range_start > 0:
            raise SimulationConfigurationError(
                "trace_end_seconds is required when trace_start_seconds is greater than zero"
            )
        if range_end is not None:
            await asyncio.to_thread(
                validate_trace_range,
                resolve_trace_path(input_data["trace_path"]),
                preset["trace_format"],
                range_start,
                float(range_end),
            )
            input_data["duration_seconds"] = max(
                1,
                math.ceil((float(range_end) - range_start) / float(input_data["scale_factor"])),
            )
        while True:
            task_id = uuid.uuid4().hex[:8]
            if task_id not in tasks and not (task_root() / task_id).exists():
                break
        task = {
            "id": task_id,
            "name": input_data["name"],
            "description": input_data["description"],
            "scenario": input_data["scenario"],
            "status": "queued",
            "endpoint_mode": input_data.get("endpoint_mode", "external"),
            "endpoint_namespace": input_data.get("endpoint_namespace"),
            "endpoint_service": input_data.get("endpoint_service"),
            "endpoint_url": input_data["endpoint_url"].rstrip("/"),
            "model_name": input_data["model_name"],
            "simulation": {
                "backend": input_data["backend"],
                "backend_options": input_data["backend_options"],
                "duration_seconds": input_data["duration_seconds"],
                "num_requests": None,
                "stream": input_data["stream"],
                "warmup_enabled": False,
                "grace_period_seconds": 30,
            },
            "prompt": {
                "type": "trace",
                "dataset": {
                    "name": input_data["trace_dataset"],
                    "scenario": preset["scenario"],
                    "tokenizer": None,
                },
                "trace": {
                    "path": input_data["trace_path"],
                    "format": preset["trace_format"],
                    "fixed_schedule": (
                        False if preset.get("source_type") == "aiperf_public_dataset" else input_data["fixed_schedule"]
                    ),
                    "timeout_seconds": input_data["trace_timeout_seconds"],
                    "synthesis_speedup_ratio": input_data["scale_factor"],
                    "start_seconds": input_data.get("trace_start_seconds", 0),
                    "end_seconds": input_data.get("trace_end_seconds"),
                },
            },
            "task_dir": str(task_root() / task_id),
            "progress_percent": 0,
            "progress_message": "Queued",
            "logs": [],
            "result": None,
            "error_message": None,
            "created_at": _now(),
            "started_at": None,
            "completed_at": None,
            "owner_pid": None,
            "owner_instance_id": None,
        }
        backend = get_backend(input_data["backend"])
        await backend.validate(task)
        tasks[task_id] = task
        await save_task(task)
    except Exception:
        if "task_id" in locals():
            tasks.pop(task_id, None)
        raise
    finally:
        async with _get_create_lock():
            pending_creates -= 1

    _schedule_task(task)
    return task


async def rerun_task(task_id: str) -> dict:
    source = await load_task(task_id)
    if source is None:
        raise SimulationConfigurationError("Simulation task not found")
    if source["status"] in {"queued", "running"}:
        raise SimulationConfigurationError("Cannot rerun an active simulation task")

    trace = source["prompt"]["trace"]
    dataset = source["prompt"]["dataset"]
    simulation = source["simulation"]
    base_name = re.sub(r" · rerun [0-9a-f]{8}$", "", source["name"])
    rerun = await create_task(
        {
            "name": base_name,
            "description": source["description"],
            "scenario": source["scenario"],
            "backend": simulation["backend"],
            "endpoint_mode": source.get("endpoint_mode", "external"),
            "endpoint_namespace": source.get("endpoint_namespace"),
            "endpoint_service": source.get("endpoint_service"),
            "endpoint_url": source["endpoint_url"],
            "model_name": source["model_name"],
            "trace_dataset": dataset["name"],
            "trace_path": trace["path"],
            "duration_seconds": simulation["duration_seconds"],
            "scale_factor": trace["synthesis_speedup_ratio"],
            "trace_start_seconds": trace.get("start_seconds", 0),
            "trace_end_seconds": trace.get("end_seconds"),
            "trace_timeout_seconds": trace["timeout_seconds"],
            "fixed_schedule": trace["fixed_schedule"],
            "stream": simulation["stream"],
            "backend_options": copy.deepcopy(simulation["backend_options"]),
        }
    )
    rerun["name"] = f"{base_name} · rerun {rerun['id']}"
    await save_task(rerun)
    return rerun


async def _run_task(task: dict) -> None:
    cancel_event = asyncio.Event()
    controllers[task["id"]] = cancel_event

    def log(message: str) -> None:
        if not message:
            return
        task["logs"].append(f"[{_now()}] {message}")
        maximum = _positive_environment("SIMULATION_MAX_TASK_LOG_LINES", 500)
        if len(task["logs"]) > maximum:
            del task["logs"][: len(task["logs"]) - maximum]
        _queue_save(task)

    def progress(percent: float, message: str) -> None:
        task["progress_percent"] = max(0, min(100, percent))
        task["progress_message"] = message
        _queue_save(task)

    context = RunContext(cancel_event=cancel_event, log=log, progress=progress)
    task["status"] = "running"
    task["owner_pid"] = os.getpid()
    task["owner_instance_id"] = service_instance_id
    task["started_at"] = _now()
    task["progress_message"] = "Simulation running"
    await save_task(task)
    try:
        task["result"] = await get_backend(task["simulation"]["backend"]).run(task, context)
        task["status"] = "completed"
        task["progress_percent"] = 100
        task["progress_message"] = "Simulation completed"
    except (SimulationCancelledError, asyncio.CancelledError):
        task["status"] = "cancelled"
        task["progress_message"] = "Simulation cancelled"
    except Exception as error:
        task["status"] = "failed"
        task["progress_message"] = "Simulation failed"
        task["error_message"] = (
            str(error) if isinstance(error, SimulationError) else f"Unexpected simulation error: {error}"
        )
        if not isinstance(error, SimulationError):
            logger.exception("Unexpected simulation task failure %s", task["id"])
    finally:
        task["completed_at"] = _now()
        controllers.pop(task["id"], None)
        await _await_saves(task["id"])
        await save_task(task)


async def stop_task(task_id: str) -> None:
    task = await load_task(task_id)
    if task is None:
        raise SimulationConfigurationError("Simulation task not found")
    if task["status"] not in {"queued", "running"}:
        raise SimulationConfigurationError("Simulation task is not running")
    controller = controllers.get(task_id)
    if controller is not None:
        controller.set()
    else:
        queued_runner = runners.pop(task_id, None)
        if queued_runner is not None:
            queued_runner.cancel()
        task["status"] = "cancelled"
        task["completed_at"] = _now()
    task["progress_message"] = "Cancellation requested"
    await save_task(task)


async def delete_task(task_id: str) -> None:
    task = await load_task(task_id)
    if task is None:
        raise SimulationConfigurationError("Simulation task not found")
    if task_id in runners or task["status"] in {"queued", "running"}:
        raise SimulationConfigurationError("Stop the simulation task before deleting it")
    await _await_saves(task_id)
    directory = task_root() / task_id
    if Path(task["task_dir"]).resolve() != directory or directory.is_symlink():
        raise SimulationConfigurationError("Simulation task directory is invalid")
    shutil.rmtree(directory)
    tasks.pop(task_id, None)
    controllers.pop(task_id, None)
    save_locks.pop(task_id, None)
    save_jobs.pop(task_id, None)


async def shutdown_service() -> None:
    """Cancel active simulations and wait for their subprocesses to terminate."""
    queued = [runner for task_id, runner in list(runners.items()) if tasks.get(task_id, {}).get("status") == "queued"]
    for runner in queued:
        runner.cancel()
    if queued:
        await asyncio.gather(*queued, return_exceptions=True)
    for event in controllers.values():
        event.set()
    active = [runner for runner in runners.values() if runner not in queued]
    if not active:
        return
    done, pending = await asyncio.wait(active, timeout=10)
    for runner in pending:
        runner.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    await asyncio.gather(*done, return_exceptions=True)


def reset_service_state() -> None:
    """Reset process-local state for focused tests."""
    global pending_creates, create_lock, run_semaphore
    for runner in runners.values():
        runner.cancel()
    tasks.clear()
    controllers.clear()
    runners.clear()
    save_locks.clear()
    save_jobs.clear()
    pending_creates = 0
    create_lock = None
    run_semaphore = None
