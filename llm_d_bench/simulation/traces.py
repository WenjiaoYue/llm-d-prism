"""Trace dataset catalog, validation, and download support."""

from __future__ import annotations

import asyncio
import csv
import hashlib
import json
import os
import uuid
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urljoin, urlparse

import aiohttp

from .errors import SimulationConfigurationError
from .timeline import build_timeline_index, timeline_index_path, timeline_response

MOONCAKE_REVISION = "9fbd622256e7a26aeea9f038e316eeb58203c102"
BAILIAN_REVISION = "5f7439c51ec248a0c585f7d90a41a6f57773b912"
DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024


def _mooncake_url(file_path: str) -> str:
    return f"https://raw.githubusercontent.com/kvcache-ai/Mooncake/{MOONCAKE_REVISION}/{file_path}"


def _bailian_url(filename: str) -> str:
    return (
        "https://media.githubusercontent.com/media/"
        "alibaba-edu/qwen-bailian-usagetraces-anon/"
        f"{BAILIAN_REVISION}/{filename}"
    )


TRACE_PRESETS = {
    item["name"]: item
    for item in [
        {
            "name": "mooncake-arxiv",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "mooncake_trace.jsonl",
            "trace_format": "mooncake_trace",
            "scenario": "chat",
            "url": _mooncake_url("FAST25-release/arxiv-trace/mooncake_trace.jsonl"),
            "sha256": "b434f1816a707f4bac697235588184ebc374c9907cb981bb65fb0643471fe711",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/kvcache-ai/Mooncake",
            "description": "Original Mooncake arXiv trace used by AIPerf documentation.",
        },
        {
            "name": "mooncake-conversation",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "conversation_trace.jsonl",
            "trace_format": "mooncake_trace",
            "scenario": "chat",
            "url": _mooncake_url("FAST25-release/traces/conversation_trace.jsonl"),
            "sha256": "b8cbb061a85206d729d91cdc2981f43c9e0d99209dce588d3af5f7934408b9df",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/kvcache-ai/Mooncake",
            "description": "Mooncake FAST'25 conversation workload.",
        },
        {
            "name": "mooncake-toolagent",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "toolagent_trace.jsonl",
            "trace_format": "mooncake_trace",
            "scenario": "api-calling",
            "url": _mooncake_url("FAST25-release/traces/toolagent_trace.jsonl"),
            "sha256": "48a2db1a13d3bc05e6330140c64f604ba366df20d3c9e128b5c35a01c1fa5f71",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/kvcache-ai/Mooncake",
            "description": "Mooncake FAST'25 tool and agent workload.",
        },
        {
            "name": "mooncake-synthetic",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "synthetic_trace.jsonl",
            "trace_format": "mooncake_trace",
            "scenario": "chat",
            "url": _mooncake_url("FAST25-release/traces/synthetic_trace.jsonl"),
            "sha256": "bd070915a98fc0ed264d7cfef2ce746002eb3076a695ec31ba2674c0111ec131",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/kvcache-ai/Mooncake",
            "description": "Mooncake FAST'25 synthetic Poisson workload.",
        },
        {
            "name": "bailian-trace-a",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "qwen_traceA_blksz_16.jsonl",
            "trace_format": "bailian_trace",
            "scenario": "chat",
            "url": _bailian_url("qwen_traceA_blksz_16.jsonl"),
            "sha256": "07cedc9ed8aff301994ac68ed4aede8123b7603673575eeba9dd677de663db17",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon",
            "description": "Alibaba Bailian anonymized to-C trace (about 56 MB).",
        },
        {
            "name": "bailian-trace-b",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "qwen_traceB_blksz_16.jsonl",
            "trace_format": "bailian_trace",
            "scenario": "api-calling",
            "url": _bailian_url("qwen_traceB_blksz_16.jsonl"),
            "sha256": "68e3f98e2d601d60d0abf4b89bc8a3654372abab7b1cde6373a13d0054379d59",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon",
            "description": "Alibaba Bailian anonymized B2B trace (about 96 MB).",
        },
        {
            "name": "bailian-coder",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "qwen_coder_blksz_16.jsonl",
            "trace_format": "bailian_trace",
            "scenario": "coding",
            "url": _bailian_url("qwen_coder_blksz_16.jsonl"),
            "sha256": "3d74974cebb7bccb69b1ca6ea210a44d9a3033443c0271ed015327284dea1aff",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon",
            "description": "Alibaba Bailian anonymized code-generation trace (about 132 MB).",
        },
        {
            "name": "bailian-thinking",
            "supported_backends": ["aiperf", "trace-replayer"],
            "filename": "qwen_thinking_blksz_16.jsonl",
            "trace_format": "bailian_trace",
            "scenario": "chat",
            "url": _bailian_url("qwen_thinking_blksz_16.jsonl"),
            "sha256": "41ac36d9d1b54d084eeb6b05e9d142ba9d02f8bf79cfc9fff418d8ab7cdee906",
            "license": "Apache-2.0",
            "source_repository": "https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon",
            "description": "Alibaba Bailian anonymized thinking trace (about 28 MB).",
        },
        {
            "name": "baseten-synthetic",
            "filename": "baseten_synthetic_trace.parquet",
            "trace_format": "baseten_trace",
            "scenario": "chat",
            "generator": "baseten_synthetic",
            "supported_backends": ["aiperf"],
            "license": "Apache-2.0",
            "source_repository": "https://github.com/ai-dynamo/aiperf",
            "description": ("Deterministic Baseten-compatible completion trace for AIPerf (10 minutes, 600 requests)."),
        },
        {
            "name": "burstgpt-conversation",
            "supported_backends": ["aiperf"],
            "filename": "burstgpt_conversation.csv",
            "trace_format": "burst_gpt_trace",
            "scenario": "chat",
            "url": "https://github.com/HPMLL/BurstGPT/releases/download/v2.0/BurstGPT_1.csv",
            "sha256": "4bb3783693d0a435686fbfc885615d2349bd067239079fa4b749f2e679e12122",
            "transform": {
                "type": "burstgpt_log_type",
                "value": "Conversation log",
            },
            "license": "CC-BY-4.0",
            "source_repository": "https://github.com/HPMLL/BurstGPT",
            "description": "BurstGPT v2 conversation traffic, filtered from BurstGPT_1.",
        },
        {
            "name": "burstgpt-api",
            "supported_backends": ["aiperf"],
            "filename": "burstgpt_api.csv",
            "trace_format": "burst_gpt_trace",
            "scenario": "api-calling",
            "url": "https://github.com/HPMLL/BurstGPT/releases/download/v2.0/BurstGPT_1.csv",
            "sha256": "4bb3783693d0a435686fbfc885615d2349bd067239079fa4b749f2e679e12122",
            "transform": {
                "type": "burstgpt_log_type",
                "value": "API log",
            },
            "license": "CC-BY-4.0",
            "source_repository": "https://github.com/HPMLL/BurstGPT",
            "description": "BurstGPT v2 API traffic, filtered from BurstGPT_1.",
        },
        {
            "name": "weka-claude-code",
            "filename": "semianalysis_cc_traces_weka_no_subagents",
            "trace_format": "weka_public_dataset",
            "scenario": "coding",
            "source_type": "aiperf_public_dataset",
            "public_dataset": "semianalysis_cc_traces_weka_no_subagents",
            "supported_backends": ["aiperf"],
            "source_repository": ("https://huggingface.co/datasets/semianalysisai/cc-traces-weka-no-subagents-051826"),
            "description": (
                "SemiAnalysis Weka Claude Code traces with top-level agent turns "
                "and subagent blocks removed (98 traces)."
            ),
        },
        {
            "name": "weka-claude-code-subagents-256k",
            "filename": "semianalysis_cc_traces_weka_with_subagents_256k",
            "trace_format": "weka_public_dataset",
            "scenario": "coding",
            "source_type": "aiperf_public_dataset",
            "public_dataset": "semianalysis_cc_traces_weka_with_subagents_256k",
            "supported_backends": ["aiperf"],
            "source_repository": ("https://huggingface.co/datasets/semianalysisai/cc-traces-weka-062126-256k"),
            "description": (
                "SemiAnalysis Weka Claude Code traces preserving parent/subagent "
                "fan-out, capped at a 256K context (393 traces)."
            ),
        },
    ]
}

_download_count = 0
_download_count_lock: asyncio.Lock | None = None
_timeline_locks: dict[str, asyncio.Lock] = {}


def trace_root() -> Path:
    return Path(os.environ.get("TRACE_REPLAY_DATA_DIR", "data/traces")).expanduser().resolve()


def resolve_trace_path(value: str) -> Path:
    if not value:
        raise SimulationConfigurationError("Trace replay requires trace_path")
    root = trace_root()
    candidate = (root / value).resolve()
    try:
        resolved_root = root.resolve(strict=True)
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as error:
        raise SimulationConfigurationError(f"Trace path does not exist: {candidate}") from error
    try:
        resolved.relative_to(resolved_root)
    except ValueError as error:
        raise SimulationConfigurationError(f"Trace path must be inside {resolved_root}") from error
    if not resolved.is_file():
        raise SimulationConfigurationError(f"Trace path must be a file: {resolved}")
    return resolved


def list_trace_presets() -> list[dict]:
    root = trace_root()
    presets = []
    for name in sorted(TRACE_PRESETS):
        preset = TRACE_PRESETS[name]
        if preset.get("source_type") == "aiperf_public_dataset":
            presets.append(
                {
                    **preset,
                    "downloaded": True,
                    "path": preset["public_dataset"],
                    "size_bytes": None,
                }
            )
            continue
        destination = root / preset["filename"]
        try:
            size = destination.stat().st_size
        except OSError:
            size = None
        presets.append({**preset, "downloaded": size is not None, "path": str(destination), "size_bytes": size})
    return presets


async def get_trace_timeline(name: str, bins: int) -> dict:
    preset = TRACE_PRESETS.get(name)
    if preset is None:
        raise KeyError(f"unknown trace preset: {name}")
    trace_path = resolve_trace_path(preset["filename"])
    lock = _timeline_locks.setdefault(str(trace_path), asyncio.Lock())
    async with lock:
        index = await asyncio.to_thread(build_timeline_index, trace_path, preset["trace_format"])
    return {
        "dataset": name,
        "trace_format": preset["trace_format"],
        **timeline_response(index, bins),
    }


def validate_trace(file_path: Path, trace_format: str) -> None:
    if trace_format == "burst_gpt_trace":
        with file_path.open(newline="", encoding="utf-8-sig") as handle:
            reader = csv.DictReader(handle)
            required = {"Timestamp", "Request tokens", "Response tokens"}
            if reader.fieldnames is None or not required.issubset(reader.fieldnames):
                raise ValueError("burst_gpt_trace is missing required CSV columns")
            try:
                row = next(reader)
            except StopIteration as error:
                raise ValueError("trace file is empty") from error
            float(row["Timestamp"])
            int(row["Request tokens"])
            int(row["Response tokens"])
        return
    if trace_format == "baseten_trace":
        if file_path.stat().st_size < 8:
            raise ValueError("baseten_trace must be a Parquet file")
        with file_path.open("rb") as handle:
            head = handle.read(4)
            handle.seek(-4, os.SEEK_END)
            tail = handle.read(4)
        if head != b"PAR1" or tail != b"PAR1":
            raise ValueError("baseten_trace must be a Parquet file")
        return
    first_line = None
    with file_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                first_line = line
                break
    if first_line is None:
        raise ValueError("trace file is empty")
    if first_line.startswith("version https://git-lfs.github.com/spec"):
        raise ValueError("download returned a Git LFS pointer instead of trace data")
    record = json.loads(first_line)
    if not isinstance(record, dict):
        raise TypeError("trace first record must be a JSON object")
    required = ["timestamp", "input_length", "output_length"]
    if trace_format == "bailian_trace":
        required.extend(["chat_id", "parent_chat_id", "turn"])
    missing = [key for key in required if key not in record]
    if missing:
        raise ValueError(f"{trace_format} first record is missing: {', '.join(missing)}")


def _generate_baseten_trace(destination: Path) -> None:
    try:
        import pyarrow as pa
        import pyarrow.parquet as pq
    except ImportError as error:
        raise ValueError("Baseten trace generation requires pyarrow") from error
    request_count = 600
    start_ms = 1_700_000_000_000
    table = pa.table(
        {
            "timestamp_start_unix_ms": [start_ms + index * 1000 for index in range(request_count)],
            "prompt": [f"Explain request {index} in one concise paragraph." for index in range(request_count)],
            "input_tokens": [64 + index % 448 for index in range(request_count)],
            "output_tokens": [32 + index % 224 for index in range(request_count)],
            "provided_session_id": [f"session-{index // 3}" for index in range(request_count)],
        }
    )
    pq.write_table(table, destination, compression="zstd")


def _transform_downloaded_trace(source: Path, destination: Path, preset: dict) -> None:
    transform = preset.get("transform", {})
    transform_type = transform.get("type")
    if transform_type == "burstgpt_log_type":
        with source.open(newline="", encoding="utf-8-sig") as input_file:
            reader = csv.DictReader(input_file)
            required = {"Timestamp", "Request tokens", "Response tokens", "Log Type"}
            if reader.fieldnames is None or not required.issubset(reader.fieldnames):
                raise ValueError("BurstGPT CSV is missing required columns")
            with destination.open("x", newline="", encoding="utf-8") as output_file:
                writer = csv.DictWriter(output_file, fieldnames=reader.fieldnames)
                writer.writeheader()
                written = 0
                for row in reader:
                    if row["Log Type"] == transform["value"]:
                        writer.writerow(row)
                        written += 1
        if written == 0:
            raise ValueError(f"BurstGPT trace contains no {transform['value']} rows")
        return
    raise ValueError(f"Unsupported trace transform: {transform_type}")


def _positive_limit(environment_name: str, default: int) -> int:
    try:
        value = int(os.environ.get(environment_name, str(default)))
    except ValueError:
        return default
    return value if value > 0 else default


def _lock() -> asyncio.Lock:
    global _download_count_lock
    if _download_count_lock is None:
        _download_count_lock = asyncio.Lock()
    return _download_count_lock


async def _reserve_download() -> None:
    global _download_count
    async with _lock():
        maximum = _positive_limit("SIMULATION_MAX_CONCURRENT_DOWNLOADS", 1)
        if _download_count >= maximum:
            raise SimulationConfigurationError("The maximum number of concurrent trace downloads is running")
        _download_count += 1


async def _release_download() -> None:
    global _download_count
    async with _lock():
        _download_count -= 1


async def download_trace_preset(name: str, force: bool = False, max_bytes: int = DEFAULT_MAX_BYTES) -> dict:
    preset = TRACE_PRESETS.get(name)
    if not preset:
        raise ValueError(f"unknown trace preset: {name}")
    if preset.get("source_type") == "aiperf_public_dataset":
        raise ValueError("AIPerf public datasets are downloaded by AIPerf when the task starts")
    if "url" in preset and urlparse(preset["url"]).scheme != "https":
        raise ValueError("trace preset URL must use HTTPS")
    await _reserve_download()
    destination = trace_root() / preset["filename"]
    lock = destination.parent / f".{destination.name}.lock"
    temporary = destination.parent / f".{destination.name}.{uuid.uuid4()}.tmp"
    transformed_temporary = destination.parent / f".{destination.name}.{uuid.uuid4()}.transformed"
    timeline_temporary = destination.parent / f".{destination.name}.{uuid.uuid4()}.timeline.tmp"
    lock_fd = None
    try:
        destination.parent.mkdir(parents=True, exist_ok=True)
        try:
            lock_fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError as error:
            raise ValueError(f"trace download is already in progress: {destination}") from error
        if not force and destination.exists():
            raise ValueError(f"{destination} already exists; pass force=true to replace it")
        digest = hashlib.sha256()
        if preset.get("generator") == "baseten_synthetic":
            await asyncio.to_thread(_generate_baseten_trace, temporary)
            os.chmod(temporary, 0o600)
            downloaded = temporary.stat().st_size
            if downloaded > max_bytes:
                raise ValueError(f"generated trace exceeds max_bytes limit ({max_bytes})")
            digest.update(temporary.read_bytes())
        else:
            timeout = aiohttp.ClientTimeout(total=60)
            downloaded = 0
            url = preset["url"]
            async with aiohttp.ClientSession(timeout=timeout, trust_env=True) as session:
                for _redirects in range(11):
                    response = await session.get(
                        url,
                        allow_redirects=False,
                        headers={"User-Agent": "Prism-trace-downloader/1"},
                    )
                    if response.status in {301, 302, 303, 307, 308}:
                        location = response.headers.get("Location")
                        response.release()
                        if not location:
                            raise ValueError("download redirect did not include a location")
                        url = urljoin(url, location)
                        if urlparse(url).scheme != "https":
                            raise ValueError("refusing redirect to a non-HTTPS URL")
                        continue
                    if response.status < 200 or response.status >= 300:
                        response.release()
                        raise ValueError(f"trace download failed with HTTP {response.status}")
                    if urlparse(str(response.url)).scheme != "https":
                        response.release()
                        raise ValueError("final download URL is not HTTPS")
                    if response.content_length is not None and response.content_length > max_bytes:
                        response.release()
                        raise ValueError(f"download exceeds max_bytes limit ({max_bytes})")
                    with temporary.open("xb") as output:
                        os.chmod(temporary, 0o600)
                        async for chunk in response.content.iter_chunked(64 * 1024):
                            downloaded += len(chunk)
                            if downloaded > max_bytes:
                                raise ValueError(f"download exceeds max_bytes limit ({max_bytes})")
                            digest.update(chunk)
                            output.write(chunk)
                    break
                else:
                    raise ValueError("too many download redirects")
        sha256 = digest.hexdigest()
        if preset.get("sha256") and sha256 != preset["sha256"]:
            raise ValueError(f"SHA-256 mismatch: expected {preset['sha256']}, got {sha256}")
        if preset.get("transform"):
            await asyncio.to_thread(
                _transform_downloaded_trace,
                temporary,
                transformed_temporary,
                preset,
            )
            os.chmod(transformed_temporary, 0o600)
            temporary.unlink()
            os.replace(transformed_temporary, temporary)
            downloaded = temporary.stat().st_size
        validate_trace(temporary, preset["trace_format"])
        await asyncio.to_thread(
            build_timeline_index,
            temporary,
            preset["trace_format"],
            output_path=timeline_temporary,
            force=True,
        )
        os.replace(temporary, destination)
        os.replace(timeline_temporary, timeline_index_path(destination))
        metadata_path = Path(f"{destination}.metadata.json")
        metadata_temporary = Path(f"{metadata_path}.{uuid.uuid4()}.tmp")
        try:
            metadata_temporary.write_text(
                json.dumps(
                    {
                        "preset": preset["name"],
                        "trace_format": preset["trace_format"],
                        "source_url": preset.get("url"),
                        "sha256": sha256,
                        "downloaded_at": datetime.now(UTC).isoformat(),
                        "license": preset["license"],
                        "source_repository": preset["source_repository"],
                        "description": preset["description"],
                    },
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
            os.chmod(metadata_temporary, 0o600)
            os.replace(metadata_temporary, metadata_path)
        finally:
            metadata_temporary.unlink(missing_ok=True)
        return {
            "path": str(destination),
            "trace_format": preset["trace_format"],
            "sha256": sha256,
            "metadata_path": str(metadata_path),
            "size_bytes": downloaded,
        }
    except (TimeoutError, aiohttp.ClientError) as error:
        raise ValueError(f"trace download request failed: {error}") from error
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
            lock.unlink(missing_ok=True)
        temporary.unlink(missing_ok=True)
        transformed_temporary.unlink(missing_ok=True)
        timeline_temporary.unlink(missing_ok=True)
        await _release_download()
