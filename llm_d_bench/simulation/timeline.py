"""Compact timeline indexes and range materialization for replay traces."""

from __future__ import annotations

import bisect
import csv
import itertools
import json
import math
import os
import uuid
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from .errors import SimulationConfigurationError

INDEX_VERSION = 2
BASE_BIN_COUNT = 2048
SPARSE_RECORD_INTERVAL = 4096


def timeline_index_path(trace_path: Path) -> Path:
    return Path(f"{trace_path}.timeline.v{INDEX_VERSION}.json")


def _timestamp_divisor(trace_format: str) -> float:
    if trace_format == "mooncake_trace":
        return 1000.0
    if trace_format == "bailian_trace":
        return 1.0
    raise SimulationConfigurationError(f"Timeline selection is not supported for {trace_format}")


def _records(trace_path: Path, timestamp_divisor: float, start_offset: int = 0) -> Iterator[tuple[int, dict, float]]:
    with trace_path.open("rb") as handle:
        handle.seek(start_offset)
        for _line_number, line in enumerate(handle, 1):
            offset = handle.tell() - len(line)
            if not line.strip():
                continue
            try:
                record = json.loads(line)
                timestamp = float(record["timestamp"]) / timestamp_divisor
            except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
                raise ValueError(f"Invalid trace timestamp near byte offset {offset}: {error}") from error
            if not isinstance(record, dict) or not math.isfinite(timestamp):
                raise ValueError(f"Invalid trace record near byte offset {offset}")
            yield offset, record, timestamp


def build_timeline_index(
    trace_path: Path,
    trace_format: str,
    *,
    output_path: Path | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Build a bounded-size density index without retaining trace records in memory."""
    trace_path = trace_path.resolve(strict=True)
    destination = output_path or timeline_index_path(trace_path)
    stat = trace_path.stat()
    if not force and destination.exists():
        try:
            cached = json.loads(destination.read_text(encoding="utf-8"))
            if (
                cached.get("version") == INDEX_VERSION
                and cached.get("trace_format") == trace_format
                and cached.get("source_size") == stat.st_size
                and cached.get("source_mtime_ns") == stat.st_mtime_ns
            ):
                return cached
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            pass

    if trace_format in {"baseten_trace", "burst_gpt_trace"}:
        if trace_format == "baseten_trace":
            try:
                import pyarrow.parquet as pq
            except ImportError as error:
                raise SimulationConfigurationError("Baseten trace timelines require pyarrow") from error
            timestamps = [
                float(value) / 1000
                for value in pq.read_table(
                    trace_path,
                    columns=["timestamp_start_unix_ms"],
                )
                .column("timestamp_start_unix_ms")
                .to_pylist()
            ]
        else:
            with trace_path.open(newline="", encoding="utf-8-sig") as handle:
                timestamps = [float(row["Timestamp"]) for row in csv.DictReader(handle) if row.get("Timestamp")]
        if not timestamps:
            raise ValueError("Trace file contains no requests")
        if any(current < previous for previous, current in itertools.pairwise(timestamps)):
            raise ValueError("Trace timestamps must be sorted in non-decreasing order")
        minimum = timestamps[0]
        maximum = timestamps[-1]
        request_count = len(timestamps)
        duration = max(0.0, maximum - minimum)
        bin_count = min(BASE_BIN_COUNT, request_count)
        counts = [0] * bin_count
        for timestamp in timestamps:
            position = (
                0
                if duration == 0
                else min(
                    bin_count - 1,
                    int((timestamp - minimum) / duration * bin_count),
                )
            )
            counts[position] += 1
        sparse_offsets = []
    else:
        timestamp_divisor = _timestamp_divisor(trace_format)
        request_count = 0
        minimum = maximum = None
        previous = None
        sparse_offsets: list[list[float | int]] = []
        for offset, _record, timestamp in _records(trace_path, timestamp_divisor):
            if previous is not None and timestamp < previous:
                raise ValueError("Trace timestamps must be sorted in non-decreasing order")
            if request_count % SPARSE_RECORD_INTERVAL == 0:
                sparse_offsets.append([timestamp, offset])
            minimum = timestamp if minimum is None else minimum
            maximum = timestamp
            previous = timestamp
            request_count += 1
        if minimum is None or maximum is None:
            raise ValueError("Trace file contains no requests")

        duration = max(0.0, maximum - minimum)
        bin_count = min(BASE_BIN_COUNT, max(1, request_count))
        counts = [0] * bin_count
        if duration == 0:
            counts[0] = request_count
        else:
            for _offset, _record, timestamp in _records(trace_path, timestamp_divisor):
                position = min(
                    bin_count - 1,
                    int((timestamp - minimum) / duration * bin_count),
                )
                counts[position] += 1

    index = {
        "version": INDEX_VERSION,
        "trace_format": trace_format,
        "source_size": stat.st_size,
        "source_mtime_ns": stat.st_mtime_ns,
        "request_count": request_count,
        "minimum_timestamp": minimum,
        "maximum_timestamp": maximum,
        "duration_seconds": duration,
        "bin_count": bin_count,
        "counts": counts,
        "sparse_offsets": sparse_offsets,
    }
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.parent / f".{destination.name}.{uuid.uuid4().hex}.tmp"
    try:
        temporary.write_text(json.dumps(index, separators=(",", ":")) + "\n", encoding="utf-8")
        os.chmod(temporary, 0o600)
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
    return index


def timeline_response(index: dict[str, Any], requested_bins: int) -> dict[str, Any]:
    source_counts = index["counts"]
    target_count = min(requested_bins, len(source_counts))
    counts = [0] * target_count
    for source_index, count in enumerate(source_counts):
        target_index = min(target_count - 1, source_index * target_count // len(source_counts))
        counts[target_index] += count
    duration = float(index["duration_seconds"])
    width = duration / target_count if duration else 0.0
    bins = [
        {
            "start_seconds": position * width,
            "end_seconds": duration if position == target_count - 1 else (position + 1) * width,
            "request_count": count,
        }
        for position, count in enumerate(counts)
    ]
    return {
        "request_count": index["request_count"],
        "duration_seconds": duration,
        "source_size_bytes": index["source_size"],
        "bin_width_seconds": width,
        "bins": bins,
    }


def validate_trace_range(
    source: Path,
    trace_format: str,
    start_seconds: float,
    end_seconds: float,
) -> dict[str, Any]:
    index = build_timeline_index(source, trace_format)
    duration = float(index["duration_seconds"])
    if (
        not math.isfinite(start_seconds)
        or not math.isfinite(end_seconds)
        or start_seconds < 0
        or end_seconds <= start_seconds
        or end_seconds > duration + 1e-6
    ):
        raise SimulationConfigurationError(f"Trace range must satisfy 0 <= start < end <= {duration:g} seconds")
    return index


def materialize_trace_range(
    source: Path,
    destination: Path,
    start_seconds: float,
    end_seconds: float,
    trace_format: str,
    *,
    timestamps_in_seconds: bool = False,
) -> int:
    """Write a selected trace interval."""
    index = validate_trace_range(source, trace_format, start_seconds, end_seconds)
    if trace_format == "burst_gpt_trace":
        absolute_start = float(index["minimum_timestamp"]) + start_seconds
        absolute_end = float(index["minimum_timestamp"]) + end_seconds
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.parent / f".{destination.name}.{uuid.uuid4().hex}.tmp"
        written = 0
        try:
            with source.open(newline="", encoding="utf-8-sig") as input_file:
                reader = csv.DictReader(input_file)
                if reader.fieldnames is None:
                    raise SimulationConfigurationError("BurstGPT trace has no CSV header")
                with temporary.open("x", newline="", encoding="utf-8") as output_file:
                    os.chmod(temporary, 0o600)
                    writer = csv.DictWriter(output_file, fieldnames=reader.fieldnames)
                    writer.writeheader()
                    for row in reader:
                        timestamp = float(row["Timestamp"])
                        if timestamp < absolute_start:
                            continue
                        if timestamp > absolute_end:
                            break
                        row["Timestamp"] = str(max(0.0, timestamp - absolute_start))
                        writer.writerow(row)
                        written += 1
            if written == 0:
                raise SimulationConfigurationError("The selected trace range contains no requests")
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)
        return written

    if trace_format == "baseten_trace":
        try:
            import pyarrow.compute as pc
            import pyarrow.parquet as pq
        except ImportError as error:
            raise SimulationConfigurationError("Baseten trace selection requires pyarrow") from error
        table = pq.read_table(source)
        timestamp_column = table.column("timestamp_start_unix_ms")
        absolute_start_ms = (float(index["minimum_timestamp"]) + start_seconds) * 1000
        absolute_end_ms = (float(index["minimum_timestamp"]) + end_seconds) * 1000
        selected = table.filter(
            pc.and_(
                pc.greater_equal(timestamp_column, absolute_start_ms),
                pc.less_equal(timestamp_column, absolute_end_ms),
            )
        )
        if selected.num_rows == 0:
            raise SimulationConfigurationError("The selected trace range contains no requests")
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.parent / f".{destination.name}.{uuid.uuid4().hex}.tmp"
        try:
            pq.write_table(selected, temporary, compression="zstd")
            os.chmod(temporary, 0o600)
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)
        return selected.num_rows

    timestamp_divisor = _timestamp_divisor(trace_format)

    absolute_start = float(index["minimum_timestamp"]) + start_seconds
    absolute_end = float(index["minimum_timestamp"]) + end_seconds
    sparse = index["sparse_offsets"]
    sparse_timestamps = [float(item[0]) for item in sparse]
    sparse_index = max(0, bisect.bisect_left(sparse_timestamps, absolute_start) - 1)
    start_offset = int(sparse[sparse_index][1])

    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.parent / f".{destination.name}.{uuid.uuid4().hex}.tmp"
    written = 0
    try:
        with temporary.open("x", encoding="utf-8") as output:
            os.chmod(temporary, 0o600)
            for _offset, record, timestamp in _records(source, timestamp_divisor, start_offset):
                if timestamp < absolute_start:
                    continue
                if timestamp > absolute_end:
                    break
                rebased = max(0.0, timestamp - absolute_start)
                record["timestamp"] = rebased if timestamps_in_seconds else rebased * timestamp_divisor
                output.write(json.dumps(record, separators=(",", ":")) + "\n")
                written += 1
        if written == 0:
            raise SimulationConfigurationError("The selected trace range contains no requests")
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
    return written
