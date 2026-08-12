"""AIPerf and Trace-Replayer simulation backend adapters."""

from __future__ import annotations

import asyncio
import json
import math
import os
import shlex
from abc import ABC, abstractmethod
from collections import Counter
from contextlib import suppress
from pathlib import Path
from typing import Any, ClassVar
from urllib.parse import urlparse

from .errors import SimulationConfigurationError, SimulationResultParseError
from .process import CommandResult, RunContext, executable_availability, execute_command
from .timeline import build_timeline_index, materialize_trace_range
from .tokenizers import ensure_tokenizer
from .traces import resolve_trace_path

SCENARIOS = [
    {
        "name": "chat",
        "display_name": "Chat",
        "description": "Conversational and general assistant traffic.",
    },
    {
        "name": "api-calling",
        "display_name": "Tool & API Use",
        "description": "Tool-use, agent, and business API traffic.",
    },
    {
        "name": "coding",
        "display_name": "Code Generation",
        "description": "Code generation and software engineering traffic.",
    },
]


def _command_for_log(executable: str, args: list[str]) -> str:
    sanitized = list(args)
    for index, value in enumerate(sanitized[:-1]):
        if value not in {"--endpoint", "--url"}:
            continue
        parsed = urlparse(sanitized[index + 1])
        hostname = parsed.hostname or ""
        if ":" in hostname:
            hostname = f"[{hostname}]"
        netloc = f"{hostname}:{parsed.port}" if parsed.port is not None else hostname
        sanitized[index + 1] = parsed._replace(
            netloc=netloc,
            params="",
            query="",
            fragment="",
        ).geturl()
    return shlex.join([executable, *sanitized])


def _number(value: Any, fallback: float = 0) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if math.isfinite(parsed) else fallback


def _average(raw: dict, name: str) -> float:
    value = raw.get(name)
    if isinstance(value, dict):
        value = value.get("avg", value.get("mean"))
    return _number(value)


def _metric(raw: dict, name: str) -> dict | None:
    value = raw.get(name)
    if not isinstance(value, dict):
        return None
    fields = {
        "mean_ms": value.get("avg", value.get("mean")),
        "p50_ms": value.get("p50"),
        "p90_ms": value.get("p90"),
        "p95_ms": value.get("p95"),
        "p99_ms": value.get("p99"),
        "min_ms": value.get("min"),
        "max_ms": value.get("max"),
        "std_ms": value.get("std"),
        "count": value.get("count"),
        "sum_ms": value.get("sum"),
    }
    metric = {
        key: parsed for key, raw_value in fields.items() if math.isfinite(parsed := _number(raw_value, float("nan")))
    }
    if not metric:
        return None
    if value.get("unit"):
        metric["unit"] = value["unit"]
    return metric


def _aiperf_profiling_record(record: dict) -> bool:
    metadata = record.get("metadata")
    if not isinstance(metadata, dict):
        return True
    return metadata.get("benchmark_phase") in (None, "profiling")


def _validate_error_rate_slo(options: dict) -> None:
    if "error_rate_slo" not in options:
        return
    value = options["error_rate_slo"]
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or not math.isfinite(float(value))
        or not 0 <= float(value) <= 100
    ):
        raise SimulationConfigurationError("error_rate_slo must be a percentage from 0 to 100")


def _validate_latency_slos(options: dict) -> None:
    for name in ("ttft_slo", "tpot_slo"):
        if name not in options:
            continue
        value = options[name]
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(float(value))
            or float(value) < 0
        ):
            raise SimulationConfigurationError(f"{name} must be a non-negative number")


def _distribution(values: list[float]) -> dict | None:
    if not values:
        return None
    ordered = sorted(values)

    def percentile(value: int) -> float:
        index = min(len(ordered) - 1, max(0, math.ceil(len(ordered) * value / 100) - 1))
        return ordered[index]

    return {
        "mean_ms": sum(values) / len(values),
        "p50_ms": percentile(50),
        "p90_ms": percentile(90),
        "p95_ms": percentile(95),
        "p99_ms": percentile(99),
        "max_ms": ordered[-1],
    }


def _trace_tpot(record: dict) -> float:
    value = _number(record.get("avg_time_between_tokens"), float("nan"))
    if math.isfinite(value):
        return value
    total_time = _number(record.get("total_time"), float("nan"))
    output_length = _number(record.get("output_length"), float("nan"))
    if math.isfinite(total_time) and math.isfinite(output_length) and output_length > 0:
        return total_time / output_length
    return float("nan")


def _response_status_code(record: dict) -> int | None:
    containers = [
        record,
        record.get("metadata"),
        record.get("trace_data"),
        record.get("error"),
    ]
    for container in containers:
        if not isinstance(container, dict):
            continue
        for key in ("status", "status_code", "response_status_code", "code"):
            value = _number(container.get(key), float("nan"))
            if math.isfinite(value) and value.is_integer() and 100 <= value <= 599:
                return int(value)
    return None


def _status_code_breakdown(counts: Counter[int | None]) -> list[dict]:
    total = sum(counts.values())
    return [
        {
            "status_code": status_code,
            "count": count,
            "percentage": count / total * 100 if total else 0,
        }
        for status_code, count in sorted(
            counts.items(),
            key=lambda item: (item[0] is None, item[0] or 0),
        )
    ]


def _completion_timeline(
    completion_seconds: list[float],
    *,
    arrival_seconds: list[float] | None = None,
    successful_completion_seconds: list[float] | None = None,
    failed_completion_seconds: list[float] | None = None,
    origin_seconds: float = 0,
    maximum_bins: int = 120,
) -> list[dict]:
    completions = sorted(
        value - origin_seconds for value in completion_seconds if math.isfinite(value) and value >= origin_seconds
    )
    arrivals = sorted(
        value - origin_seconds for value in (arrival_seconds or []) if math.isfinite(value) and value >= origin_seconds
    )
    values = completions + arrivals
    if not values:
        return []
    duration = max(max(values), 0.001)
    bin_count = min(maximum_bins, max(1, math.ceil(duration)))
    width = duration / bin_count
    completed_counts = [0] * bin_count
    successful_counts = [0] * bin_count
    failed_counts = [0] * bin_count
    arrival_counts = [0] * bin_count
    for value in completions:
        index = min(bin_count - 1, int(value / width))
        completed_counts[index] += 1
    for values, counts in (
        (
            completion_seconds if successful_completion_seconds is None else successful_completion_seconds,
            successful_counts,
        ),
        (failed_completion_seconds or [], failed_counts),
    ):
        for raw_value in values:
            value = raw_value - origin_seconds
            if math.isfinite(value) and value >= 0:
                index = min(bin_count - 1, int(value / width))
                counts[index] += 1
    for value in arrivals:
        index = min(bin_count - 1, int(value / width))
        arrival_counts[index] += 1
    cumulative_completed = 0
    cumulative_arrived = 0
    timeline = []
    for index, completed_count in enumerate(completed_counts):
        arrival_count = arrival_counts[index]
        cumulative_completed += completed_count
        cumulative_arrived += arrival_count
        timeline.append(
            {
                "start_seconds": index * width,
                "end_seconds": duration if index == bin_count - 1 else (index + 1) * width,
                "arrived_requests": arrival_count,
                "completed_requests": completed_count,
                "successful_requests": successful_counts[index],
                "failed_requests": failed_counts[index],
                "cumulative_arrived": cumulative_arrived,
                "cumulative_completed": cumulative_completed,
            }
        )
    return timeline


def _latency_timeline(
    records: list[tuple[float, float]],
    *,
    arrival_seconds: list[float] | None = None,
    origin_seconds: float = 0,
    end_seconds: float | None = None,
    maximum_bins: int = 120,
) -> list[dict]:
    values = [
        (arrived - origin_seconds, latency_ms)
        for arrived, latency_ms in records
        if math.isfinite(arrived) and arrived >= origin_seconds and math.isfinite(latency_ms) and latency_ms >= 0
    ]
    arrivals = [
        arrived - origin_seconds
        for arrived in (arrival_seconds or [])
        if math.isfinite(arrived) and arrived >= origin_seconds
    ]
    if not values and not arrivals:
        return []
    duration = max(
        max((arrived + latency_ms / 1000 for arrived, latency_ms in values), default=0),
        max(arrivals, default=0),
        (end_seconds - origin_seconds) if end_seconds is not None else 0,
        0.001,
    )
    bin_count = min(maximum_bins, max(1, math.ceil(duration)))
    width = duration / bin_count
    buckets: list[list[float]] = [[] for _ in range(bin_count)]
    arrival_counts = [0] * bin_count
    for arrived, latency_ms in values:
        index = min(bin_count - 1, int(arrived / width))
        buckets[index].append(latency_ms)
    for arrived in arrivals:
        index = min(bin_count - 1, int(arrived / width))
        arrival_counts[index] += 1
    timeline = []
    for index, bucket in enumerate(buckets):
        ordered = sorted(bucket)
        p95_index = max(0, math.ceil(len(ordered) * 0.95) - 1)
        timeline.append(
            {
                "start_seconds": index * width,
                "end_seconds": duration if index == bin_count - 1 else (index + 1) * width,
                "request_count": len(ordered),
                "request_arrival_rps": arrival_counts[index] / width,
                "average_latency_ms": sum(ordered) / len(ordered) if ordered else None,
                "p95_latency_ms": ordered[p95_index] if ordered else None,
            }
        )
    return timeline


def _rate_timelines(
    records: list[tuple[float, float, float, bool]],
    *,
    origin_seconds: float = 0,
    maximum_bins: int = 120,
) -> tuple[list[dict], list[dict]]:
    values = [
        (arrived - origin_seconds, completed - origin_seconds, output_tokens, failed)
        for arrived, completed, output_tokens, failed in records
        if math.isfinite(arrived)
        and arrived >= origin_seconds
        and math.isfinite(completed)
        and completed >= origin_seconds
    ]
    if not values:
        return [], []
    duration = max(max(max(arrived, completed) for arrived, completed, _, _ in values), 0.001)
    bin_count = min(maximum_bins, max(1, math.ceil(duration)))
    width = duration / bin_count
    arrival_counts = [0] * bin_count
    completion_buckets: list[list[tuple[float, bool]]] = [[] for _ in range(bin_count)]
    for arrived, completed, output_tokens, failed in values:
        arrival_index = min(bin_count - 1, int(arrived / width))
        arrival_counts[arrival_index] += 1
        index = min(bin_count - 1, int(completed / width))
        completion_buckets[index].append((max(0, output_tokens), failed))
    throughput = []
    errors = []
    cumulative_failures = 0
    for index, bucket in enumerate(completion_buckets):
        arrival_count = arrival_counts[index]
        request_count = len(bucket)
        failed_count = sum(1 for _, failed in bucket if failed)
        output_tokens = sum(tokens for tokens, _ in bucket)
        cumulative_failures += failed_count
        bounds = {
            "start_seconds": index * width,
            "end_seconds": duration if index == bin_count - 1 else (index + 1) * width,
        }
        throughput.append(
            {
                **bounds,
                "request_arrival_rps": arrival_count / width,
                "request_completion_rps": request_count / width,
                "token_throughput_tps": output_tokens / width,
                "arrived_requests": arrival_count,
                "completed_requests": request_count,
                "output_tokens": output_tokens,
            }
        )
        errors.append(
            {
                **bounds,
                "failed_requests": failed_count,
                "error_rate_percent": failed_count / request_count * 100 if request_count else 0,
                "cumulative_failures": cumulative_failures,
            }
        )
    return throughput, errors


def _artifact(kind: str, path: Path, media_type: str) -> dict:
    return {"kind": kind, "path": str(path), "media_type": media_type}


def _read_object(path: Path, label: str) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise TypeError("must be a JSON object")
        return value
    except Exception as error:
        raise SimulationResultParseError(f"{label}: {error}") from error


async def _execution_trace_path(task: dict, backend_name: str, *, mooncake_timestamps_in_seconds: bool = False) -> Path:
    trace = task["prompt"]["trace"]
    source = resolve_trace_path(trace["path"])
    start_seconds = float(trace.get("start_seconds", 0))
    end_seconds = trace.get("end_seconds")
    if end_seconds is None:
        if start_seconds > 0:
            raise SimulationConfigurationError(
                "trace_end_seconds is required when trace_start_seconds is greater than zero"
            )
        if not (mooncake_timestamps_in_seconds and trace["format"] == "mooncake_trace"):
            return source
        index = await asyncio.to_thread(build_timeline_index, source, trace["format"])
        end_seconds = float(index["duration_seconds"])
    elif not (mooncake_timestamps_in_seconds and trace["format"] == "mooncake_trace"):
        index = await asyncio.to_thread(build_timeline_index, source, trace["format"])
        if start_seconds <= 0 and float(end_seconds) >= float(index["duration_seconds"]) - 1e-6:
            return source
    suffix = {
        "baseten_trace": ".parquet",
        "burst_gpt_trace": ".csv",
    }.get(trace["format"], ".jsonl")
    destination = Path(task["task_dir"]) / "artifacts" / backend_name / f"selected_trace{suffix}"
    await asyncio.to_thread(
        materialize_trace_range,
        source,
        destination,
        start_seconds,
        float(end_seconds),
        trace["format"],
        timestamps_in_seconds=(mooncake_timestamps_in_seconds and trace["format"] == "mooncake_trace"),
    )
    return destination


def _visit_json_lines(
    path: Path,
    label: str,
    visit,
    *,
    tolerate_incomplete: bool = False,
) -> None:
    with path.open("r", encoding="utf-8") as handle:
        for index, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                value = json.loads(line)
                if not isinstance(value, dict):
                    raise TypeError("record is not an object")
                visit(value)
            except Exception as error:
                if tolerate_incomplete:
                    continue
                raise SimulationResultParseError(f"{label} at line {index}: {error}") from error


def completion_timeline_from_artifacts(
    task: dict,
    *,
    tolerate_incomplete: bool = False,
) -> list[dict]:
    backend = task["simulation"]["backend"]
    root = Path(task["task_dir"]) / "artifacts" / backend
    completions: list[float] = []
    successful_completions: list[float] = []
    failed_completions: list[float] = []
    arrivals: list[float] = []
    origins: list[float] = []

    if backend == "trace-replayer":
        path = root / "requests.jsonl"

        def visit_trace(record: dict) -> None:
            arrived = _number(record.get("s_time"), float("nan")) / 1000
            completed = _number(record.get("e_time"), float("nan")) / 1000
            if math.isfinite(arrived):
                arrivals.append(arrived)
            if math.isfinite(completed):
                completions.append(completed)
                status = int(_number(record.get("status"), 0))
                failed = bool(record.get("error") or record.get("timeout")) or not 200 <= status < 300
                (failed_completions if failed else successful_completions).append(completed)

        if path.is_file():
            _visit_json_lines(
                path,
                "Invalid Trace-Replayer request output",
                visit_trace,
                tolerate_incomplete=tolerate_incomplete,
            )
        return _completion_timeline(
            completions,
            arrival_seconds=arrivals,
            successful_completion_seconds=successful_completions,
            failed_completion_seconds=failed_completions,
        )

    path = next(
        (candidate for candidate in root.rglob("profile_export.jsonl") if candidate.is_file()),
        None,
    )

    def visit_aiperf(record: dict) -> None:
        if not _aiperf_profiling_record(record):
            return
        metadata = record.get("metadata")
        if not isinstance(metadata, dict):
            return
        started = _number(metadata.get("request_start_ns"), float("nan")) / 1_000_000_000
        completed = _number(metadata.get("request_end_ns"), float("nan")) / 1_000_000_000
        if math.isfinite(started):
            origins.append(started)
            arrivals.append(started)
        if math.isfinite(completed):
            completions.append(completed)
            (failed_completions if record.get("error") else successful_completions).append(completed)

    if path is not None:
        _visit_json_lines(
            path,
            "Invalid AIPerf record",
            visit_aiperf,
            tolerate_incomplete=tolerate_incomplete,
        )
    return _completion_timeline(
        completions,
        arrival_seconds=arrivals,
        successful_completion_seconds=successful_completions,
        failed_completion_seconds=failed_completions,
        origin_seconds=min(origins) if origins else 0,
    )


def live_completion_timeline_from_artifacts(task: dict) -> list[dict]:
    return completion_timeline_from_artifacts(task, tolerate_incomplete=True)


def status_code_breakdown_from_artifacts(
    task: dict,
    *,
    tolerate_incomplete: bool = False,
) -> list[dict]:
    backend = task["simulation"]["backend"]
    root = Path(task["task_dir"]) / "artifacts" / backend
    path = (
        root / "requests.jsonl"
        if backend == "trace-replayer"
        else next(
            (candidate for candidate in root.rglob("profile_export.jsonl") if candidate.is_file()),
            None,
        )
    )
    if path is None or not path.is_file():
        return []

    counts: Counter[int | None] = Counter()

    def visit(record: dict) -> None:
        if backend == "aiperf" and not _aiperf_profiling_record(record):
            return
        status_code = _response_status_code(record)
        failed = bool(record.get("error") or record.get("timeout")) or (
            status_code is not None and not 200 <= status_code < 300
        )
        if failed:
            counts[status_code] += 1

    _visit_json_lines(
        path,
        f"Invalid {backend} request output",
        visit,
        tolerate_incomplete=tolerate_incomplete,
    )
    return _status_code_breakdown(counts)


def response_code_issues_from_artifacts(
    task: dict,
    status_code: int | None,
    *,
    offset: int = 0,
    limit: int = 100,
    tolerate_incomplete: bool = False,
) -> dict:
    backend = task["simulation"]["backend"]
    root = Path(task["task_dir"]) / "artifacts" / backend
    path = (
        root / "requests.jsonl"
        if backend == "trace-replayer"
        else next(
            (candidate for candidate in root.rglob("profile_export.jsonl") if candidate.is_file()),
            None,
        )
    )
    if path is None or not path.is_file():
        return {"total": 0, "issues": []}

    issues: list[dict] = []
    total = 0
    record_number = 0

    def error_message(record: dict) -> str | None:
        value = record.get("error") or record.get("timeout")
        if isinstance(value, dict):
            for key in ("message", "detail", "type", "code"):
                if value.get(key):
                    return str(value[key])[:1000]
            return json.dumps(value, ensure_ascii=True)[:1000]
        if value:
            return str(value)[:1000]
        for key in ("error_message", "message", "detail", "response_body"):
            if record.get(key):
                return str(record[key])[:1000]
        return None

    def visit(record: dict) -> None:
        nonlocal total, record_number
        if backend == "aiperf" and not _aiperf_profiling_record(record):
            return
        record_number += 1
        current_code = _response_status_code(record)
        failed = bool(record.get("error") or record.get("timeout")) or (
            current_code is not None and not 200 <= current_code < 300
        )
        if not failed or current_code != status_code:
            return
        total += 1
        if total <= offset or len(issues) >= limit:
            return

        metadata = record.get("metadata")
        metrics = record.get("metrics")
        metadata = metadata if isinstance(metadata, dict) else {}
        metrics = metrics if isinstance(metrics, dict) else {}
        if backend == "trace-replayer":
            started = _number(record.get("s_time"), float("nan")) / 1000
            completed = _number(record.get("e_time"), float("nan")) / 1000
            input_tokens = _number(record.get("input_length"), float("nan"))
            output_tokens = _number(record.get("output_length"), float("nan"))
        else:
            started = _number(metadata.get("request_start_ns"), float("nan")) / 1_000_000_000
            completed = _number(metadata.get("request_end_ns"), float("nan")) / 1_000_000_000
            input_metric = metrics.get("input_sequence_length")
            output_metric = metrics.get("output_sequence_length")
            input_tokens = _number(
                input_metric.get("value") if isinstance(input_metric, dict) else input_metric,
                float("nan"),
            )
            output_tokens = _number(
                output_metric.get("value") if isinstance(output_metric, dict) else output_metric,
                float("nan"),
            )
        issues.append(
            {
                "request_number": record_number,
                "request_id": (
                    record.get("request_id") or metadata.get("request_id") or record.get("id") or metadata.get("id")
                ),
                "status_code": current_code,
                "error": error_message(record),
                "started_at_seconds": started if math.isfinite(started) else None,
                "latency_ms": (
                    max(0, completed - started) * 1000 if math.isfinite(started) and math.isfinite(completed) else None
                ),
                "input_tokens": input_tokens if math.isfinite(input_tokens) else None,
                "output_tokens": output_tokens if math.isfinite(output_tokens) else None,
            }
        )

    _visit_json_lines(
        path,
        f"Invalid {backend} request output",
        visit,
        tolerate_incomplete=tolerate_incomplete,
    )
    return {"total": total, "issues": issues}


def latency_timelines_from_artifacts(
    task: dict,
    *,
    tolerate_incomplete: bool = False,
) -> dict[str, list[dict]]:
    backend = task["simulation"]["backend"]
    root = Path(task["task_dir"]) / "artifacts" / backend
    latency_records: list[tuple[float, float]] = []
    ttft_records: list[tuple[float, float]] = []
    tpot_records: list[tuple[float, float]] = []
    arrivals: list[float] = []
    completions: list[float] = []

    if backend == "trace-replayer":
        path = root / "requests.jsonl"

        def visit_trace(record: dict) -> None:
            arrived_ms = _number(record.get("s_time"), float("nan"))
            completed_ms = _number(record.get("e_time"), float("nan"))
            if math.isfinite(arrived_ms) and math.isfinite(completed_ms):
                arrived = arrived_ms / 1000
                arrivals.append(arrived)
                latency_records.append((arrived, max(0, completed_ms - arrived_ms)))
                completions.append(completed_ms / 1000)
                ttft = _number(record.get("first_token_time"), float("nan"))
                tpot = _trace_tpot(record)
                if math.isfinite(ttft):
                    ttft_records.append((arrived, ttft))
                if math.isfinite(tpot):
                    tpot_records.append((arrived, tpot))

        if path.is_file():
            _visit_json_lines(
                path,
                "Invalid Trace-Replayer request output",
                visit_trace,
                tolerate_incomplete=tolerate_incomplete,
            )
        end = max(completions) if completions else None
        return {
            "latency_timeline": _latency_timeline(latency_records, arrival_seconds=arrivals, end_seconds=end),
            "ttft_timeline": _latency_timeline(ttft_records, arrival_seconds=arrivals, end_seconds=end),
            "tpot_timeline": _latency_timeline(tpot_records, arrival_seconds=arrivals, end_seconds=end),
        }

    path = next(
        (candidate for candidate in root.rglob("profile_export.jsonl") if candidate.is_file()),
        None,
    )

    def visit_aiperf(record: dict) -> None:
        if not _aiperf_profiling_record(record):
            return
        metadata = record.get("metadata")
        metrics = record.get("metrics")
        if not isinstance(metadata, dict) or not isinstance(metrics, dict):
            return
        arrived = _number(metadata.get("request_start_ns"), float("nan")) / 1_000_000_000
        completed = _number(metadata.get("request_end_ns"), float("nan")) / 1_000_000_000
        latency = metrics.get("request_latency")
        latency_ms = _number(
            latency.get("value") if isinstance(latency, dict) else latency,
            float("nan"),
        )
        if math.isfinite(arrived):
            arrivals.append(arrived)
            if math.isfinite(latency_ms):
                latency_records.append((arrived, latency_ms))
            for metric_name, destination in (
                ("time_to_first_token", ttft_records),
                ("inter_token_latency", tpot_records),
            ):
                metric = metrics.get(metric_name)
                value = _number(
                    metric.get("value") if isinstance(metric, dict) else metric,
                    float("nan"),
                )
                if math.isfinite(value):
                    destination.append((arrived, value))
        if math.isfinite(completed):
            completions.append(completed)

    if path is not None:
        _visit_json_lines(
            path,
            "Invalid AIPerf record",
            visit_aiperf,
            tolerate_incomplete=tolerate_incomplete,
        )
    origin = min(arrivals, default=0)
    end = max(completions) if completions else None
    return {
        "latency_timeline": _latency_timeline(
            latency_records,
            arrival_seconds=arrivals,
            origin_seconds=origin,
            end_seconds=end,
        ),
        "ttft_timeline": _latency_timeline(
            ttft_records,
            arrival_seconds=arrivals,
            origin_seconds=origin,
            end_seconds=end,
        ),
        "tpot_timeline": _latency_timeline(
            tpot_records,
            arrival_seconds=arrivals,
            origin_seconds=origin,
            end_seconds=end,
        ),
    }


def rate_timelines_from_artifacts(
    task: dict,
    *,
    tolerate_incomplete: bool = False,
) -> tuple[list[dict], list[dict]]:
    backend = task["simulation"]["backend"]
    root = Path(task["task_dir"]) / "artifacts" / backend
    records: list[tuple[float, float, float, bool]] = []
    origins: list[float] = []

    if backend == "trace-replayer":
        path = root / "requests.jsonl"

        def visit_trace(record: dict) -> None:
            arrived = _number(record.get("s_time"), float("nan")) / 1000
            completed = _number(record.get("e_time"), float("nan")) / 1000
            status = int(_number(record.get("status"), 0))
            failed = bool(record.get("error") or record.get("timeout")) or not 200 <= status < 300
            if math.isfinite(arrived) and math.isfinite(completed):
                records.append((arrived, completed, _number(record.get("output_length")), failed))

        if path.is_file():
            _visit_json_lines(
                path,
                "Invalid Trace-Replayer request output",
                visit_trace,
                tolerate_incomplete=tolerate_incomplete,
            )
        return _rate_timelines(records)

    path = next(
        (candidate for candidate in root.rglob("profile_export.jsonl") if candidate.is_file()),
        None,
    )

    def visit_aiperf(record: dict) -> None:
        if not _aiperf_profiling_record(record):
            return
        metadata = record.get("metadata")
        metrics = record.get("metrics")
        if not isinstance(metadata, dict):
            return
        started = _number(metadata.get("request_start_ns"), float("nan")) / 1_000_000_000
        completed = _number(metadata.get("request_end_ns"), float("nan")) / 1_000_000_000
        if math.isfinite(started):
            origins.append(started)
        timestamp = completed if math.isfinite(completed) else started
        if not math.isfinite(timestamp):
            return
        metrics = metrics if isinstance(metrics, dict) else {}
        output_metric = metrics.get("output_sequence_length")
        output_tokens = _number(output_metric.get("value") if isinstance(output_metric, dict) else output_metric)
        records.append((started, timestamp, output_tokens, bool(record.get("error"))))

    if path is not None:
        _visit_json_lines(
            path,
            "Invalid AIPerf record",
            visit_aiperf,
            tolerate_incomplete=tolerate_incomplete,
        )
    return _rate_timelines(records, origin_seconds=min(origins) if origins else 0)


def live_summary_from_artifacts(task: dict) -> dict:
    completion_timeline = completion_timeline_from_artifacts(
        task,
        tolerate_incomplete=True,
    )
    latency_timelines = latency_timelines_from_artifacts(
        task,
        tolerate_incomplete=True,
    )
    throughput_timeline, error_timeline = rate_timelines_from_artifacts(
        task,
        tolerate_incomplete=True,
    )

    duration = throughput_timeline[-1]["end_seconds"] if throughput_timeline else 0
    completed_requests = sum(point["completed_requests"] for point in throughput_timeline)
    output_tokens = sum(point["output_tokens"] for point in throughput_timeline)
    successful_requests = sum(point["successful_requests"] for point in completion_timeline)
    failed_requests = sum(point["failed_requests"] for point in completion_timeline)
    total_requests = successful_requests + failed_requests

    def mean_metric(timeline: list[dict]) -> dict:
        samples = [
            (point["request_count"], point["average_latency_ms"])
            for point in timeline
            if point["request_count"] and point["average_latency_ms"] is not None
        ]
        count = sum(item_count for item_count, _ in samples)
        return {"mean_ms": (sum(item_count * value for item_count, value in samples) / count if count else None)}

    return {
        "completion_timeline": completion_timeline,
        "throughput_timeline": throughput_timeline,
        "error_timeline": error_timeline,
        "status_code_breakdown": status_code_breakdown_from_artifacts(
            task,
            tolerate_incomplete=True,
        ),
        "total_requests": total_requests,
        "successful_requests": successful_requests,
        "failed_requests": failed_requests,
        "success_rate": (successful_requests / total_requests * 100 if total_requests else None),
        "throughput_rps": completed_requests / duration if duration else None,
        "throughput_tps": output_tokens / duration if duration else None,
        "ttft": mean_metric(latency_timelines["ttft_timeline"]),
        "tpot": mean_metric(latency_timelines["tpot_timeline"]),
    }


class CommandBackend(ABC):
    name: str
    display_name: str
    trace_formats: list[str]
    capabilities: dict
    scenarios = SCENARIOS

    @property
    @abstractmethod
    def executable(self) -> str: ...

    @abstractmethod
    async def validate(self, task: dict) -> None: ...

    @abstractmethod
    async def command(self, task: dict) -> tuple[list[str], int]: ...

    @abstractmethod
    async def parse(self, task: dict, command: CommandResult, version: str | None) -> dict: ...

    def descriptor(self) -> dict:
        return {
            "name": self.name,
            "display_name": self.display_name,
            "api_version": 1,
            **executable_availability(self.executable),
            "scenarios": self.scenarios,
            "capabilities": {**self.capabilities, "trace_formats": self.trace_formats},
        }

    async def prepare_executable(self, context: RunContext) -> str:
        return self.executable

    def backend_version(self, detected_version: str | None) -> str | None:
        return detected_version

    async def run(self, task: dict, context: RunContext) -> dict:
        context.progress(2, "Preparing simulation")
        await self.validate(task)
        executable = await self.prepare_executable(context)
        availability = executable_availability(executable)
        if not availability["available"]:
            raise SimulationConfigurationError(availability["unavailable_reason"] or "Backend unavailable")
        args, timeout = await self.command(task)
        trace = task["prompt"]["trace"]
        if trace.get("end_seconds") is not None:
            input_path = None
            for flag in ("--input-file", "--dataset-path"):
                if flag in args:
                    input_path = args[args.index(flag) + 1]
                    break
            materialized = input_path is not None and Path(input_path).is_relative_to(Path(task["task_dir"]))
            context.log(
                "Replay range: "
                f"{float(trace.get('start_seconds', 0)):.3f}s-"
                f"{float(trace['end_seconds']):.3f}s source time; "
                f"scale={float(trace['synthesis_speedup_ratio']):g}x; "
                f"duration={task['simulation']['duration_seconds']}s"
                + (f"; {'materialized input' if materialized else 'input'}={input_path}" if input_path else "")
            )
            if materialized and task["simulation"]["backend"] == "aiperf" and trace["format"] == "baseten_trace":
                context.log(
                    "Range strategy: materialized Baseten slice because AIPerf 0.12.0 "
                    "misanchors native fixed-schedule offsets when replay-speedup is not 1"
                )
        context.log(f"Command: {_command_for_log(executable, args)}")
        context.progress(5, "Starting simulation backend")
        result = await execute_command(
            executable,
            args,
            Path(task["task_dir"]) / "artifacts" / self.name,
            timeout,
            context,
            progress_duration_seconds=float(task["simulation"]["duration_seconds"]),
        )
        context.progress(92, "Processing simulation results")
        parsed = await self.parse(
            task,
            result,
            self.backend_version(availability["version"]),
        )
        context.progress(98, "Finalizing simulation results")
        return parsed

    @staticmethod
    def command_artifacts(result: CommandResult) -> list[dict]:
        return [
            _artifact("stdout", result.stdout_path, "text/plain"),
            _artifact("stderr", result.stderr_path, "text/plain"),
        ]


class AIPerfBackendBase(CommandBackend):
    name = "aiperf"
    display_name = "AIPerf"
    trace_formats: ClassVar[list[str]] = [
        "mooncake_trace",
        "bailian_trace",
        "baseten_trace",
        "burst_gpt_trace",
        "weka_public_dataset",
    ]
    capabilities: ClassVar[dict] = {
        "prompt_kinds": ["trace"],
        "arrival_patterns": [],
        "supports_duration": True,
        "supports_request_count": False,
        "supports_request_rate": False,
        "supports_streaming": True,
        "supports_per_request_results": True,
        "supports_cancellation": True,
        "supports_trace_range": True,
        "scale_factor_trace_formats": ["baseten_trace"],
        "trace_format_capabilities": {
            "mooncake_trace": {
                "supports_trace_range": True,
                "supports_scale_factor": False,
            },
            "bailian_trace": {
                "supports_trace_range": True,
                "supports_scale_factor": False,
            },
            "baseten_trace": {
                "supports_trace_range": True,
                "supports_scale_factor": True,
            },
            "burst_gpt_trace": {
                "supports_trace_range": True,
                "supports_scale_factor": False,
            },
            "weka_public_dataset": {
                "supports_trace_range": False,
                "supports_scale_factor": False,
            },
        },
        "advanced_options": [
            {"name": "random_seed", "label": "Random seed", "minimum": 0},
            {
                "name": "num_profile_runs",
                "label": "Profile runs",
                "minimum": 1,
                "maximum": 10,
                "default": 1,
            },
            {
                "name": "profile_run_cooldown_seconds",
                "label": "Run cooldown (seconds)",
                "minimum": 0,
            },
            {
                "name": "concurrency",
                "label": "Session concurrency",
                "minimum": 1,
                "default": 1,
                "trace_formats": ["weka_public_dataset"],
            },
            {
                "name": "max_context_length",
                "label": "Maximum context length",
                "minimum": 1,
                "trace_formats": ["weka_public_dataset"],
            },
            {
                "name": "trace_idle_gap_cap_seconds",
                "label": "Trace idle-gap cap (seconds)",
                "minimum": 0,
                "trace_formats": ["weka_public_dataset"],
            },
        ],
    }
    allowed_options: ClassVar[set[str]] = {
        "ui_type",
        "random_seed",
        "num_profile_runs",
        "profile_run_cooldown_seconds",
        "concurrency",
        "max_context_length",
        "trace_idle_gap_cap_seconds",
        "error_rate_slo",
        "ttft_slo",
        "tpot_slo",
    }

    async def validate(self, task: dict) -> None:
        trace = task["prompt"]["trace"]
        options = task["simulation"]["backend_options"]
        unknown = sorted(set(options) - self.allowed_options)
        if unknown:
            raise SimulationConfigurationError(f"Unsupported backend options: {', '.join(unknown)}")
        _validate_error_rate_slo(options)
        _validate_latency_slos(options)
        integer_ranges = {
            "random_seed": (0, None),
            "num_profile_runs": (1, 10),
            "concurrency": (1, None),
            "max_context_length": (1, None),
        }
        for option, (minimum, maximum) in integer_ranges.items():
            if option not in options:
                continue
            value = options[option]
            if (
                not isinstance(value, int)
                or isinstance(value, bool)
                or value < minimum
                or (maximum is not None and value > maximum)
            ):
                maximum_text = f" and at most {maximum}" if maximum is not None else ""
                raise SimulationConfigurationError(
                    f"AIPerf {option} must be an integer of at least {minimum}{maximum_text}"
                )
        for option in ("profile_run_cooldown_seconds", "trace_idle_gap_cap_seconds"):
            if option in options and (
                not isinstance(options[option], (int, float))
                or isinstance(options[option], bool)
                or not math.isfinite(float(options[option]))
                or float(options[option]) < 0
            ):
                raise SimulationConfigurationError(f"AIPerf {option} must be a non-negative number")
        if float(options.get("profile_run_cooldown_seconds", 0)) > 0 and int(options.get("num_profile_runs", 1)) <= 1:
            raise SimulationConfigurationError(
                "AIPerf profile_run_cooldown_seconds requires num_profile_runs greater than 1"
            )
        weka_options = {"concurrency", "max_context_length", "trace_idle_gap_cap_seconds"}
        if trace["format"] != "weka_public_dataset" and weka_options.intersection(options):
            raise SimulationConfigurationError("AIPerf Weka options are only supported by Weka public datasets")
        if trace["format"] != "weka_public_dataset" and not trace["fixed_schedule"]:
            raise SimulationConfigurationError("AIPerf Simulation requires fixed-schedule trace replay")
        if task["simulation"]["duration_seconds"] < 1:
            raise SimulationConfigurationError("AIPerf Simulation requires duration_seconds of at least 1")
        if trace["format"] not in self.trace_formats:
            raise SimulationConfigurationError(f"Unsupported AIPerf trace format '{trace['format']}'")
        if trace["timeout_seconds"] <= 0:
            raise SimulationConfigurationError("AIPerf trace_timeout_seconds must be greater than zero")
        if trace["synthesis_speedup_ratio"] <= 0:
            raise SimulationConfigurationError("AIPerf synthesis_speedup_ratio must be greater than zero")
        if trace["format"] != "baseten_trace" and trace["synthesis_speedup_ratio"] != 1:
            raise SimulationConfigurationError(
                f"AIPerf {trace['format']} does not support synthesis_speedup_ratio values other than 1.0"
            )
        if trace["format"] == "weka_public_dataset":
            if not trace["path"].startswith("semianalysis_cc_traces_weka_"):
                raise SimulationConfigurationError("Invalid AIPerf Weka public dataset")
        else:
            resolve_trace_path(trace["path"])

    async def command(self, task: dict) -> tuple[list[str], int]:
        trace = task["prompt"]["trace"]
        options = task["simulation"]["backend_options"]
        args = [
            "profile",
            "--model",
            task["model_name"],
            "--url",
            task["endpoint_url"],
            "--endpoint-type",
            "completions" if trace["format"] == "baseten_trace" else "chat",
            "--artifact-dir",
            str(Path(task["task_dir"]) / "artifacts" / self.name),
            "--ui-type",
            str(options.get("ui_type", "none")),
        ]
        if task["simulation"]["stream"]:
            args.append("--streaming")
        if trace["format"] == "weka_public_dataset":
            args.extend(
                [
                    "--public-dataset",
                    trace["path"],
                    "--concurrency",
                    str(options.get("concurrency", 1)),
                ]
            )
            weka_flags = {
                "max_context_length": "--max-context-length",
                "trace_idle_gap_cap_seconds": "--trace-idle-gap-cap-seconds",
            }
            for option, flag in weka_flags.items():
                if option in options:
                    args.extend([flag, str(options[option])])
        else:
            use_native_offsets = trace.get("end_seconds") is not None and not (
                trace["format"] == "baseten_trace" and float(trace["synthesis_speedup_ratio"]) != 1
            )
            execution_trace = (
                resolve_trace_path(trace["path"])
                if use_native_offsets
                else await _execution_trace_path(task, self.name)
            )
            args.extend(
                [
                    "--input-file",
                    str(execution_trace),
                    "--custom-dataset-type",
                    trace["format"],
                    "--fixed-schedule",
                    ("--replay-speedup" if trace["format"] == "baseten_trace" else "--synthesis-speedup-ratio"),
                    str(trace["synthesis_speedup_ratio"]),
                ]
            )
            if use_native_offsets:
                index = await asyncio.to_thread(
                    build_timeline_index,
                    execution_trace,
                    trace["format"],
                )
                offset_origin = 0.0 if trace["format"] == "baseten_trace" else float(index["minimum_timestamp"])
                start_offset_ms = round((offset_origin + float(trace.get("start_seconds", 0))) * 1000)
                end_offset_ms = round((offset_origin + float(trace["end_seconds"])) * 1000)
                args.extend(
                    [
                        "--fixed-schedule-start-offset",
                        str(start_offset_ms),
                        "--fixed-schedule-end-offset",
                        str(end_offset_ms),
                    ]
                )
        args.extend(
            [
                "--benchmark-duration",
                str(task["simulation"]["duration_seconds"]),
                "--benchmark-grace-period",
                str(task["simulation"]["grace_period_seconds"]),
            ]
        )
        tokenizer = task["prompt"]["dataset"].get("tokenizer")
        if tokenizer:
            args.extend(["--tokenizer", tokenizer])
        if "random_seed" in options:
            args.extend(["--random-seed", str(options["random_seed"])])
        if "num_profile_runs" in options:
            args.extend(["--num-profile-runs", str(options["num_profile_runs"])])
        if "profile_run_cooldown_seconds" in options and int(options.get("num_profile_runs", 1)) > 1:
            args.extend(
                [
                    "--profile-run-cooldown-seconds",
                    str(options["profile_run_cooldown_seconds"]),
                ]
            )
        return (
            args,
            math.ceil(trace["timeout_seconds"]) + task["simulation"]["grace_period_seconds"] + 180,
        )

    async def parse(self, task: dict, command: CommandResult, version: str | None) -> dict:
        root = Path(task["task_dir"]) / "artifacts" / self.name
        files = sorted(path for path in root.rglob("*") if path.is_file())

        def named(filename: str) -> Path | None:
            return next((path for path in files if path.name == filename), None)

        summary_path = named("profile_export_aiperf.json")
        if summary_path is None:
            raise SimulationResultParseError("AIPerf did not produce profile_export_aiperf.json")
        raw = _read_object(summary_path, "Invalid AIPerf summary")
        requests_path = named("profile_export.jsonl")
        successful = failed = 0
        total_input = total_output = 0.0
        completion_seconds: list[float] = []
        successful_completion_seconds: list[float] = []
        failed_completion_seconds: list[float] = []
        request_start_seconds: list[float] = []
        latency_records: list[tuple[float, float]] = []
        ttft_records: list[tuple[float, float]] = []
        tpot_records: list[tuple[float, float]] = []
        rate_records: list[tuple[float, float, float, bool]] = []

        def visit(record: dict) -> None:
            nonlocal successful, failed, total_input, total_output
            if not _aiperf_profiling_record(record):
                return
            metadata = record.get("metadata")
            started = completed = float("nan")
            if isinstance(metadata, dict):
                metrics = record.get("metrics") if isinstance(record.get("metrics"), dict) else {}
                started = _number(metadata.get("request_start_ns"), float("nan"))
                completed = _number(metadata.get("request_end_ns"), float("nan"))
                if math.isfinite(started):
                    request_start_seconds.append(started / 1_000_000_000)
                if math.isfinite(completed):
                    completion_seconds.append(completed / 1_000_000_000)
                request_latency = metrics.get("request_latency")
                latency_ms = _number(
                    (request_latency.get("value") if isinstance(request_latency, dict) else request_latency),
                    float("nan"),
                )
                if math.isfinite(started) and math.isfinite(latency_ms):
                    arrived = started / 1_000_000_000
                    latency_records.append((arrived, latency_ms))
                    for metric_name, destination in (
                        ("time_to_first_token", ttft_records),
                        ("inter_token_latency", tpot_records),
                    ):
                        metric = metrics.get(metric_name)
                        value = _number(
                            metric.get("value") if isinstance(metric, dict) else metric,
                            float("nan"),
                        )
                        if math.isfinite(value):
                            destination.append((arrived, value))
            if record.get("error"):
                failed += 1
                timestamp = completed / 1_000_000_000 if math.isfinite(completed) else started / 1_000_000_000
                if math.isfinite(timestamp):
                    failed_completion_seconds.append(timestamp)
                    rate_records.append((started / 1_000_000_000, timestamp, 0, True))
                return
            successful += 1
            metrics = record.get("metrics") if isinstance(record.get("metrics"), dict) else {}
            input_metric = metrics.get("input_sequence_length")
            output_metric = metrics.get("output_sequence_length")
            total_input += _number(input_metric.get("value") if isinstance(input_metric, dict) else None)
            total_output += _number(output_metric.get("value") if isinstance(output_metric, dict) else None)
            timestamp = completed / 1_000_000_000 if math.isfinite(completed) else started / 1_000_000_000
            if math.isfinite(timestamp):
                successful_completion_seconds.append(timestamp)
                rate_records.append(
                    (
                        started / 1_000_000_000,
                        timestamp,
                        _number(output_metric.get("value") if isinstance(output_metric, dict) else output_metric),
                        False,
                    )
                )

        if requests_path:
            _visit_json_lines(requests_path, "Invalid AIPerf record", visit)
        total = successful + failed
        if raw.get("request_count") is not None:
            successful = _average(raw, "request_count")
        if raw.get("error_request_count") is not None:
            failed = _average(raw, "error_request_count")
        if raw.get("request_count") is not None or raw.get("error_request_count") is not None:
            total = successful + failed
        if raw.get("total_isl") is not None:
            total_input = _average(raw, "total_isl")
        if raw.get("total_osl") is not None:
            total_output = _average(raw, "total_osl")
        elif raw.get("total_output_tokens") is not None:
            total_output = _average(raw, "total_output_tokens")
        latency = _metric(raw, "request_latency")
        ttft = _metric(raw, "time_to_first_token")
        tpot = _metric(raw, "inter_token_latency")
        warnings: list[str] = []
        missing_streaming_metrics = [name for name, value in (("TTFT", ttft), ("TPOT", tpot)) if value is None]
        if missing_streaming_metrics:
            unavailable = " and ".join(missing_streaming_metrics)
            if task["simulation"]["stream"]:
                warnings.append(f"AIPerf did not export {unavailable} metrics for this task.")
            else:
                warnings.append(
                    f"{unavailable} metrics are unavailable because this task used non-streaming "
                    "responses. Enable Stream responses to collect them."
                )
        drift_values = {
            percentile: _average(raw, f"replay_sched_lag_{percentile}")
            for percentile in ("p50", "p90", "p99")
            if raw.get(f"replay_sched_lag_{percentile}") is not None
        }
        drift = {f"{percentile}_ms": value for percentile, value in drift_values.items()} if drift_values else None
        artifacts = self.command_artifacts(command)
        for path, kind, media in [
            (summary_path, "summary", "application/json"),
            (requests_path, "per_request", "application/x-ndjson"),
            (named("profile_export_aiperf.csv"), "summary_csv", "text/csv"),
            (named("inputs.json"), "inputs", "application/json"),
            (named("aiperf.log"), "tool_log", "text/plain"),
        ]:
            if path:
                artifacts.append(_artifact(kind, path, media))
        wall_time = (command.completed_at - command.started_at).total_seconds()
        throughput_timeline, error_timeline = _rate_timelines(
            rate_records,
            origin_seconds=(min(request_start_seconds) if request_start_seconds else 0),
        )
        return {
            "run_id": task["id"],
            "backend": self.name,
            "backend_version": version,
            "summary": {
                "total_requests": total,
                "successful_requests": successful,
                "failed_requests": failed,
                "success_rate": successful / total * 100 if total else 0,
                "duration_seconds": _average(raw, "benchmark_duration") or wall_time,
                "throughput_rps": _average(raw, "request_throughput"),
                "throughput_tps": _average(raw, "output_token_throughput"),
                "input_throughput_tps": _average(raw, "input_token_throughput"),
                "total_throughput_tps": _average(raw, "total_token_throughput"),
                "request_error_rate": _average(raw, "request_error_rate"),
                "effective_concurrency": _average(raw, "effective_concurrency"),
                "total_input_tokens": total_input,
                "total_output_tokens": total_output,
                "completion_timeline": _completion_timeline(
                    completion_seconds,
                    arrival_seconds=request_start_seconds,
                    successful_completion_seconds=successful_completion_seconds,
                    failed_completion_seconds=failed_completion_seconds,
                    origin_seconds=(min(request_start_seconds) if request_start_seconds else 0),
                ),
                "latency_timeline": _latency_timeline(
                    latency_records,
                    arrival_seconds=request_start_seconds,
                    origin_seconds=(min(request_start_seconds) if request_start_seconds else 0),
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "ttft_timeline": _latency_timeline(
                    ttft_records,
                    arrival_seconds=request_start_seconds,
                    origin_seconds=(min(request_start_seconds) if request_start_seconds else 0),
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "tpot_timeline": _latency_timeline(
                    tpot_records,
                    arrival_seconds=request_start_seconds,
                    origin_seconds=(min(request_start_seconds) if request_start_seconds else 0),
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "throughput_timeline": throughput_timeline,
                "error_timeline": error_timeline,
                "status_code_breakdown": status_code_breakdown_from_artifacts(task),
                "latency": latency,
                "ttft": ttft,
                "tpot": tpot,
                "drift": drift,
            },
            "artifacts": artifacts,
            "per_request": [],
            "backend_metrics": raw,
            "warnings": warnings,
        }


class TraceReplayerBackendBase(CommandBackend):
    name = "trace-replayer"
    display_name = "Trace-Replayer"
    trace_formats: ClassVar[list[str]] = ["mooncake_trace", "bailian_trace"]
    allowed_options: ClassVar[set[str]] = {
        "tokenizer_config",
        "num_producer",
        "channel_capacity",
        "threads",
        "ttft_slo",
        "tpot_slo",
        "early_stop_error_threshold",
        "metric_percentiles",
        "error_rate_slo",
    }

    @property
    def capabilities(self) -> dict:
        return {
            "prompt_kinds": ["trace"],
            "arrival_patterns": [],
            "supports_duration": True,
            "supports_request_count": False,
            "supports_request_rate": False,
            "supports_streaming": True,
            "supports_per_request_results": True,
            "supports_cancellation": True,
            "supports_trace_range": True,
            "scale_factor_trace_formats": list(self.trace_formats),
            "trace_format_capabilities": {
                trace_format: {
                    "supports_trace_range": True,
                    "trace_range_mode": "duration",
                    "supports_scale_factor": True,
                }
                for trace_format in self.trace_formats
            },
            "default_tokenizer_configured": True,
            "managed_tokenizer": True,
        }

    def _tokenizer_paths(self, task: dict) -> tuple[Path, Path]:
        value = task["prompt"]["dataset"].get("tokenizer") or os.environ.get("TRACE_REPLAYER_TOKENIZER")
        if not value:
            raise SimulationConfigurationError(
                "Trace-Replayer requires a tokenizer override or server-side TRACE_REPLAYER_TOKENIZER"
            )
        tokenizer = Path(value).expanduser().resolve()
        if tokenizer.is_dir():
            tokenizer = tokenizer / "tokenizer.json"
        configured = task["simulation"]["backend_options"].get("tokenizer_config")
        config = (
            Path(str(configured)).expanduser().resolve() if configured else tokenizer.parent / "tokenizer_config.json"
        )
        if not tokenizer.is_file():
            raise SimulationConfigurationError(f"Trace-Replayer tokenizer.json does not exist: {tokenizer}")
        if not config.is_file():
            raise SimulationConfigurationError(f"Trace-Replayer tokenizer_config.json does not exist: {config}")
        return tokenizer, config

    async def validate(self, task: dict) -> None:
        trace = task["prompt"]["trace"]
        options = task["simulation"]["backend_options"]
        unknown = sorted(set(options) - self.allowed_options)
        if unknown:
            raise SimulationConfigurationError(f"Unsupported backend options: {', '.join(unknown)}")
        _validate_error_rate_slo(options)
        _validate_latency_slos(options)
        resolve_trace_path(trace["path"])
        if trace["format"] not in self.trace_formats:
            raise SimulationConfigurationError(f"Unsupported Trace-Replayer trace format '{trace['format']}'")
        if not trace["fixed_schedule"]:
            raise SimulationConfigurationError("Trace-Replayer always replays recorded timestamps")
        if trace["synthesis_speedup_ratio"] <= 0:
            raise SimulationConfigurationError("Trace-Replayer scale factor must be greater than zero")
        if task["simulation"]["duration_seconds"] < 1:
            raise SimulationConfigurationError("Trace-Replayer duration_seconds must be at least 1")
        tokenizer, config = await ensure_tokenizer(task["model_name"])
        task["prompt"]["dataset"]["tokenizer"] = str(tokenizer)
        options["tokenizer_config"] = str(config)
        self._tokenizer_paths(task)
        percentiles = options.get("metric_percentiles")
        if percentiles is not None and (not isinstance(percentiles, list) or not percentiles):
            raise SimulationConfigurationError("metric_percentiles must be a non-empty list")

    async def command(self, task: dict) -> tuple[list[str], int]:
        trace = task["prompt"]["trace"]
        options = task["simulation"]["backend_options"]
        tokenizer, config = self._tokenizer_paths(task)
        root = Path(task["task_dir"]) / "artifacts" / self.name
        endpoint = task["endpoint_url"]
        execution_trace = await _execution_trace_path(task, self.name, mooncake_timestamps_in_seconds=True)
        if not urlparse(endpoint).path.rstrip("/").endswith("/v1/chat/completions"):
            endpoint = f"{endpoint}/v1/chat/completions"
        args = [
            "--tokenizer",
            str(tokenizer),
            "--tokenizer-config",
            str(config),
            "--endpoint",
            endpoint,
            "--api",
            "openai",
            "--dataset",
            "bailian" if trace["format"] == "bailian_trace" else "mooncake",
            "--dataset-path",
            str(execution_trace),
            "--scale-factor",
            str(trace["synthesis_speedup_ratio"]),
            "--time-in-secs",
            str(math.ceil(task["simulation"]["duration_seconds"])),
            "--output-path",
            str(root / "requests.jsonl"),
            "--summary-path",
            str(root / "summary.json"),
            "--model-name",
            task["model_name"],
        ]
        if task["simulation"]["stream"]:
            args.append("--stream")
        flags = {
            "num_producer": "--num-producer",
            "channel_capacity": "--channel-capacity",
            "threads": "--threads",
            "ttft_slo": "--ttft-slo",
            "tpot_slo": "--tpot-slo",
            "early_stop_error_threshold": "--early-stop-error-threshold",
        }
        for option, flag in flags.items():
            if option in options:
                args.extend([flag, str(options[option])])
        if isinstance(options.get("metric_percentiles"), list):
            args.extend(["--metric-percentile", ",".join(map(str, options["metric_percentiles"]))])
        return (
            args,
            math.ceil(task["simulation"]["duration_seconds"]) + task["simulation"]["grace_period_seconds"] + 180,
        )

    async def parse(self, task: dict, command: CommandResult, version: str | None) -> dict:
        root = Path(task["task_dir"]) / "artifacts" / self.name
        summary_path = root / "summary.json"
        requests_path = root / "requests.jsonl"
        raw = _read_object(summary_path, "Invalid Trace-Replayer summary")
        request_count = 0
        total_input_tokens = 0.0
        drift_values: list[float] = []
        arrival_seconds: list[float] = []
        completion_seconds: list[float] = []
        successful_completion_seconds: list[float] = []
        failed_completion_seconds: list[float] = []
        latency_records: list[tuple[float, float]] = []
        ttft_records: list[tuple[float, float]] = []
        tpot_records: list[tuple[float, float]] = []
        rate_records: list[tuple[float, float, float, bool]] = []

        def visit(record: dict) -> None:
            nonlocal request_count, total_input_tokens
            request_count += 1
            total_input_tokens += _number(record.get("input_length"))
            drift = _number(record.get("s_time_drift"), float("nan"))
            if math.isfinite(drift):
                drift_values.append(drift)
            arrived = _number(record.get("s_time"), float("nan"))
            if math.isfinite(arrived):
                arrival_seconds.append(arrived / 1000)
            completed = _number(record.get("e_time"), float("nan"))
            if math.isfinite(completed):
                completion_seconds.append(completed / 1000)
            if math.isfinite(arrived) and math.isfinite(completed):
                arrived_seconds = arrived / 1000
                latency_records.append((arrived_seconds, max(0, completed - arrived)))
                ttft = _number(record.get("first_token_time"), float("nan"))
                tpot = _trace_tpot(record)
                if math.isfinite(ttft):
                    ttft_records.append((arrived_seconds, ttft))
                if math.isfinite(tpot):
                    tpot_records.append((arrived_seconds, tpot))
            status = int(_number(record.get("status"), 0))
            failed = bool(record.get("error") or record.get("timeout")) or not 200 <= status < 300
            if math.isfinite(completed):
                (failed_completion_seconds if failed else successful_completion_seconds).append(completed / 1000)
                rate_records.append(
                    (
                        arrived / 1000,
                        completed / 1000,
                        _number(record.get("output_length")),
                        failed,
                    )
                )

        with suppress(FileNotFoundError):
            _visit_json_lines(requests_path, "Invalid Trace-Replayer request output", visit)
        total = _number(raw.get("requests_total"), request_count)
        successful = _number(raw.get("requests_success"))

        def latency(prefix: str) -> dict:
            return {
                "mean_ms": _number(raw.get(f"{prefix}_mean_ms")),
                "p50_ms": _number(raw.get(f"{prefix}_p50_ms")),
                "p90_ms": _number(raw.get(f"{prefix}_p90_ms")),
                "p95_ms": _number(raw.get(f"{prefix}_p95_ms")),
                "p99_ms": _number(raw.get(f"{prefix}_p99_ms")),
            }

        artifacts = self.command_artifacts(command)
        artifacts.append(_artifact("summary", summary_path, "application/json"))
        if requests_path.exists():
            artifacts.append(_artifact("per_request", requests_path, "application/x-ndjson"))
        throughput_timeline, error_timeline = _rate_timelines(rate_records)
        return {
            "run_id": task["id"],
            "backend": self.name,
            "backend_version": version,
            "summary": {
                "total_requests": total,
                "successful_requests": successful,
                "failed_requests": max(0, total - successful),
                "success_rate": successful / total * 100 if total else 0,
                "duration_seconds": _number(raw.get("duration_ms")) / 1000,
                "throughput_rps": _number(raw.get("throughput_rps")),
                "throughput_tps": _number(raw.get("throughput_tps")),
                "total_input_tokens": total_input_tokens,
                "total_output_tokens": _number(raw.get("output_tokens_total")),
                "completion_timeline": _completion_timeline(
                    completion_seconds,
                    arrival_seconds=arrival_seconds,
                    successful_completion_seconds=successful_completion_seconds,
                    failed_completion_seconds=failed_completion_seconds,
                ),
                "latency_timeline": _latency_timeline(
                    latency_records,
                    arrival_seconds=arrival_seconds,
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "ttft_timeline": _latency_timeline(
                    ttft_records,
                    arrival_seconds=arrival_seconds,
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "tpot_timeline": _latency_timeline(
                    tpot_records,
                    arrival_seconds=arrival_seconds,
                    end_seconds=(max(completion_seconds) if completion_seconds else None),
                ),
                "throughput_timeline": throughput_timeline,
                "error_timeline": error_timeline,
                "status_code_breakdown": status_code_breakdown_from_artifacts(task),
                "latency": latency("e2e"),
                "ttft": latency("ttft"),
                "tpot": latency("tpot"),
                "drift": _distribution(drift_values),
            },
            "artifacts": artifacts,
            "per_request": [],
            "backend_metrics": raw,
            "warnings": [],
        }


from .aiperf_backend import AIPerfBackend  # noqa: E402
from .trace_replayer_backend import TraceReplayerBackend  # noqa: E402

_BACKENDS = {"aiperf": AIPerfBackend(), "trace-replayer": TraceReplayerBackend()}


def list_backends() -> list[dict]:
    return [_BACKENDS[name].descriptor() for name in sorted(_BACKENDS)]


def get_backend(name: str) -> CommandBackend:
    backend = _BACKENDS.get(name)
    if backend is None:
        raise SimulationConfigurationError(f"Unknown simulation backend '{name}'")
    descriptor = backend.descriptor()
    if not descriptor["available"]:
        raise SimulationConfigurationError(
            f"Simulation backend '{name}' is unavailable: {descriptor['unavailable_reason']}"
        )
    return backend
