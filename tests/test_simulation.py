import asyncio
import json
import shutil
import sys
from datetime import UTC, datetime
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import llm_d_bench.simulation.service as simulation_service
from llm_d_bench.api import app
from llm_d_bench.simulation import aiperf_backend, trace_replayer_backend
from llm_d_bench.simulation.backends import (
    AIPerfBackend,
    TraceReplayerBackend,
    _command_for_log,
    _execution_trace_path,
    list_backends,
    live_completion_timeline_from_artifacts,
    live_summary_from_artifacts,
    response_code_issues_from_artifacts,
    status_code_breakdown_from_artifacts,
)
from llm_d_bench.simulation.endpoints import models_url
from llm_d_bench.simulation.errors import (
    SimulationCancelledError,
    SimulationConfigurationError,
)
from llm_d_bench.simulation.process import CommandResult, RunContext, execute_command
from llm_d_bench.simulation.service import (
    create_task,
    delete_task,
    list_tasks,
    load_task,
    rerun_task,
    reset_service_state,
    save_task,
)
from llm_d_bench.simulation.timeline import (
    build_timeline_index,
    materialize_trace_range,
    timeline_response,
)
from llm_d_bench.simulation.tokenizers import ensure_tokenizer, model_cache_path
from llm_d_bench.simulation.traces import (
    TRACE_PRESETS,
    _transform_downloaded_trace,
    download_trace_preset,
    resolve_trace_path,
    validate_trace,
)


@pytest.fixture
def simulation_root(tmp_path, monkeypatch):
    traces = tmp_path / "traces"
    tasks = tmp_path / "tasks"
    traces.mkdir()
    monkeypatch.setenv("TRACE_REPLAY_DATA_DIR", str(traces))
    monkeypatch.setenv("SIMULATION_TASK_ROOT", str(tasks))
    monkeypatch.setenv("AIPERF_EXECUTABLE", sys.executable)
    monkeypatch.setenv("TRACE_REPLAYER_EXECUTABLE", sys.executable)
    reset_service_state()
    yield tmp_path
    reset_service_state()
    shutil.rmtree(tmp_path, ignore_errors=True)


def task_record(root: Path, task_id: str, status: str = "completed") -> dict:
    now = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    return {
        "id": task_id,
        "name": f"task {task_id}",
        "description": "",
        "scenario": "chat",
        "status": status,
        "endpoint_url": "http://127.0.0.1:8000",
        "model_name": "model",
        "simulation": {
            "backend": "aiperf",
            "backend_options": {},
            "duration_seconds": 60,
            "num_requests": None,
            "stream": True,
            "warmup_enabled": False,
            "grace_period_seconds": 30,
        },
        "prompt": {
            "type": "trace",
            "dataset": {
                "name": "mooncake-arxiv",
                "scenario": "chat",
                "tokenizer": None,
            },
            "trace": {
                "path": "mooncake_trace.jsonl",
                "format": "mooncake_trace",
                "fixed_schedule": True,
                "timeout_seconds": 900,
                "synthesis_speedup_ratio": 1,
            },
        },
        "task_dir": str(root / "tasks" / task_id),
        "progress_percent": 100 if status == "completed" else 0,
        "progress_message": status,
        "logs": ["large log"],
        "result": None,
        "error_message": None,
        "created_at": now,
        "started_at": None,
        "completed_at": now if status in {"completed", "failed", "cancelled"} else None,
        "owner_pid": None,
        "owner_instance_id": None,
    }


def test_catalog_and_fastapi_contract(simulation_root):
    backends = list_backends()
    assert [backend["name"] for backend in backends] == ["aiperf", "trace-replayer"]
    assert all(backend["version"] for backend in backends)
    capabilities = {backend["name"]: backend["capabilities"] for backend in backends}
    assert capabilities["aiperf"]["supports_trace_range"] is True
    assert capabilities["aiperf"]["scale_factor_trace_formats"] == ["baseten_trace"]
    assert {option["name"] for option in capabilities["aiperf"]["advanced_options"]} >= {
        "num_profile_runs",
        "concurrency",
        "max_context_length",
    }
    assert capabilities["trace-replayer"]["supports_trace_range"] is True
    assert {
        capability["trace_range_mode"]
        for capability in capabilities["trace-replayer"]["trace_format_capabilities"].values()
    } == {"duration"}
    assert capabilities["trace-replayer"]["scale_factor_trace_formats"] == [
        "mooncake_trace",
        "bailian_trace",
    ]
    assert TRACE_PRESETS["bailian-coder"]["scenario"] == "coding"
    with TestClient(app) as client:
        assert client.get("/api/health").status_code == 200
        assert client.get("/api/simulation/health").status_code == 200
        assert client.get("/api/simulation/docs").status_code == 200
        assert client.get("/api/simulation/openapi.json").status_code == 200
        assert client.get("/api/simulation/backends").status_code == 200
        scenarios = client.get("/api/simulation/scenarios").json()["scenarios"]
        assert [scenario["name"] for scenario in scenarios] == [
            "chat",
            "api-calling",
            "coding",
        ]
        datasets = client.get("/api/simulation/trace-datasets").json()["presets"]
        coder = next(item for item in datasets if item["name"] == "bailian-coder")
        assert coder["supported_backends"] == ["aiperf", "trace-replayer"]
        baseten = next(item for item in datasets if item["name"] == "baseten-synthetic")
        assert baseten["supported_backends"] == ["aiperf"]
        weka = next(item for item in datasets if item["name"] == "weka-claude-code")
        assert weka["scenario"] == "coding"
        assert weka["supported_backends"] == ["aiperf"]
        assert weka["source_type"] == "aiperf_public_dataset"
        assert weka["downloaded"] is True
        burst = next(item for item in datasets if item["name"] == "burstgpt-conversation")
        assert burst["supported_backends"] == ["aiperf"]
        assert not any(item["name"].startswith("azure-") for item in datasets)
        assert (
            client.post(
                "/api/simulation/trace-datasets/download",
                json={"preset": "unknown", "url": "https://example.com/trace"},
            ).status_code
            == 422
        )
        assert client.get("/api/simulation/tasks?created_after=not-a-date").status_code == 422
        assert (
            client.post(
                "/api/simulation/models/discover",
                json={"endpoint_url": "not-a-url"},
            ).status_code
            == 400
        )


def test_task_details_backfills_backend_version(simulation_root):
    task = task_record(simulation_root, "1234abcd")
    task["result"] = {
        "run_id": task["id"],
        "backend": "trace-replayer",
        "backend_version": None,
        "summary": {},
        "artifacts": [],
        "per_request": [],
        "backend_metrics": {},
        "warnings": [],
    }
    asyncio.run(save_task(task))

    with TestClient(app) as client:
        response = client.get("/api/simulation/tasks/1234abcd")

    assert response.status_code == 200
    assert response.json()["result"]["backend_version"].startswith("0.2.0+")
    assert asyncio.run(load_task(task["id"]))["result"]["backend_version"].startswith("0.2.0+")


def test_models_url_normalization():
    assert models_url("http://localhost:8000") == "http://localhost:8000/v1/models"
    assert models_url("https://example.com/v1") == "https://example.com/v1/models"
    assert models_url("https://example.com/v1/chat/completions?ignored=true") == "https://example.com/v1/models"


def test_command_log_quotes_arguments_and_redacts_url_credentials():
    command = _command_for_log(
        "/opt/trace replayer",
        [
            "--endpoint",
            "https://user:secret@example.com:8443/v1/chat/completions?token=secret#fragment",
            "--model-name",
            "model name",
        ],
    )

    assert command == (
        "'/opt/trace replayer' --endpoint https://example.com:8443/v1/chat/completions --model-name 'model name'"
    )
    assert "secret" not in command
    assert "user" not in command


@pytest.mark.parametrize(
    ("environment_name", "backend_type", "backend_module"),
    [
        (
            "TRACE_REPLAYER_EXECUTABLE",
            TraceReplayerBackend,
            trace_replayer_backend,
        ),
        ("AIPERF_EXECUTABLE", AIPerfBackend, aiperf_backend),
    ],
)
@pytest.mark.asyncio
async def test_backend_installs_its_executable(
    simulation_root,
    monkeypatch,
    environment_name,
    backend_type,
    backend_module,
):
    monkeypatch.delenv(environment_name)
    monkeypatch.setenv(
        "SIMULATION_BACKEND_CACHE_DIR",
        str(simulation_root / "backend-cache"),
    )
    if environment_name == "AIPERF_EXECUTABLE":
        monkeypatch.setattr(
            backend_module.sys,
            "executable",
            str(simulation_root / "runtime" / "bin" / "python"),
        )
    monkeypatch.setattr(
        backend_module.shutil,
        "which",
        lambda executable: None,
    )
    backend = backend_type()
    destination = backend.managed_executable_path()

    def install(path):
        assert path == destination
        path.parent.mkdir(parents=True)
        path.write_text("#!/bin/sh\n", encoding="utf-8")

    monkeypatch.setattr(backend_type, "_install", staticmethod(install))
    logs = []
    context = RunContext(asyncio.Event(), logs.append, lambda *_args: None)
    executable = await backend.prepare_executable(context)

    assert executable == str(destination)
    assert destination.is_file()
    assert "install" in logs[0].lower()
    assert str(destination) in logs[1]


@pytest.mark.parametrize("backend", [AIPerfBackend(), TraceReplayerBackend()])
@pytest.mark.asyncio
async def test_all_command_backends_log_the_launch_command(
    simulation_root,
    monkeypatch,
    backend,
):
    task = task_record(simulation_root, "1234abcd")
    task["simulation"]["backend"] = backend.name
    if backend.name == "aiperf":
        task["prompt"]["trace"].update({"start_seconds": 10, "end_seconds": 20})
    executable = sys.executable
    logs = []

    async def validate(_task):
        return None

    async def prepare(_context):
        return executable

    async def command(_task):
        args = ["--version"]
        if backend.name == "aiperf":
            args.extend(["--input-file", "/tmp/selected_trace.parquet"])
        return args, 10

    async def parse(_task, _result, _version):
        return {}

    async def execute(*_args, **_kwargs):
        root = Path(task["task_dir"])
        root.mkdir(parents=True)
        now = datetime.now(UTC)
        return CommandResult(0, now, now, root / "stdout.log", root / "stderr.log")

    monkeypatch.setattr(backend, "validate", validate)
    monkeypatch.setattr(backend, "prepare_executable", prepare)
    monkeypatch.setattr(backend, "command", command)
    monkeypatch.setattr(backend, "parse", parse)
    monkeypatch.setattr("llm_d_bench.simulation.backends.execute_command", execute)
    context = RunContext(asyncio.Event(), logs.append, lambda *_args: None)

    await backend.run(task, context)

    assert any(log.startswith(f"Command: {executable} --version") for log in logs)
    if backend.name == "aiperf":
        assert any(
            "Replay range: 10.000s-20.000s source time" in log and "input=/tmp/selected_trace.parquet" in log
            for log in logs
        )


@pytest.mark.asyncio
async def test_rerun_copies_configuration(simulation_root, monkeypatch):
    original = task_record(simulation_root, "1234abcd")
    original["name"] = "production replay"
    original["endpoint_mode"] = "in-cluster"
    original["endpoint_namespace"] = "serving"
    original["endpoint_service"] = "gateway"
    original["simulation"]["backend_options"] = {"threads": 4}
    original["prompt"]["trace"]["start_seconds"] = 10
    original["prompt"]["trace"]["end_seconds"] = 40
    await save_task(original)
    captured = {}

    async def fake_create_task(input_data):
        captured.update(input_data)
        return {
            **original,
            "id": "87654321",
            "task_dir": str(simulation_root / "tasks/87654321"),
        }

    monkeypatch.setattr("llm_d_bench.simulation.service.create_task", fake_create_task)
    rerun = await rerun_task(original["id"])
    assert rerun["name"] == "production replay · rerun 87654321"
    assert captured["endpoint_mode"] == "in-cluster"
    assert captured["endpoint_namespace"] == "serving"
    assert captured["trace_start_seconds"] == 10
    assert captured["trace_end_seconds"] == 40
    assert captured["backend_options"] == {"threads": 4}


@pytest.mark.asyncio
async def test_queued_tasks_run_in_creation_order(simulation_root, monkeypatch):
    monkeypatch.setenv("SIMULATION_MAX_CONCURRENT_TASKS", "1")
    first = task_record(simulation_root, "11111111", "queued")
    second = task_record(simulation_root, "22222222", "queued")
    started = []
    first_release = asyncio.Event()
    second_release = asyncio.Event()

    async def fake_run(task):
        task["status"] = "running"
        started.append(task["id"])
        await (first_release if task["id"] == first["id"] else second_release).wait()
        task["status"] = "completed"

    monkeypatch.setattr(simulation_service, "_run_task", fake_run)
    simulation_service._schedule_task(first)
    simulation_service._schedule_task(second)
    scheduled = list(simulation_service.runners.values())
    await asyncio.sleep(0.05)
    assert started == ["11111111"]
    assert second["status"] == "queued"

    first_release.set()
    for _ in range(20):
        if len(started) == 2:
            break
        await asyncio.sleep(0.01)
    assert started == ["11111111", "22222222"]
    second_release.set()
    await asyncio.gather(*scheduled)


@pytest.mark.asyncio
async def test_managed_tokenizer_uses_model_cache(simulation_root, monkeypatch):
    monkeypatch.delenv("TRACE_REPLAYER_TOKENIZER", raising=False)
    monkeypatch.setenv(
        "SIMULATION_TOKENIZER_CACHE_DIR",
        str(simulation_root / "tokenizers"),
    )
    cached = model_cache_path("organization/model")
    cached.mkdir(parents=True)
    (cached / "tokenizer.json").write_text('{"version":"1"}\n', encoding="utf-8")
    (cached / "tokenizer_config.json").write_text('{"model_max_length":4096}\n', encoding="utf-8")
    tokenizer, config = await ensure_tokenizer("organization/model")
    assert tokenizer == cached / "tokenizer.json"
    assert config == cached / "tokenizer_config.json"


@pytest.mark.asyncio
async def test_backend_scenario_dataset_file_binding(simulation_root):
    trace = simulation_root / "traces" / "qwen_coder_blksz_16.jsonl"
    trace.write_text("{}\n", encoding="utf-8")
    request = {
        "name": "mismatch",
        "description": "",
        "scenario": "chat",
        "backend": "aiperf",
        "endpoint_url": "http://127.0.0.1:8000",
        "model_name": "model",
        "trace_dataset": "bailian-coder",
        "trace_path": trace.name,
        "tokenizer": None,
        "duration_seconds": 60,
        "scale_factor": 1,
        "trace_timeout_seconds": 3600,
        "fixed_schedule": True,
        "stream": True,
        "backend_options": {},
    }
    with pytest.raises(SimulationConfigurationError, match="belongs to scenario 'coding'"):
        await create_task(request)
    request["scenario"] = "coding"
    request["trace_path"] = "other.jsonl"
    with pytest.raises(SimulationConfigurationError, match="does not match"):
        await create_task(request)
    request["trace_path"] = trace.name
    request["scale_factor"] = 2
    with pytest.raises(SimulationConfigurationError, match="does not support scale_factor"):
        await create_task(request)
    request.update(
        {
            "backend": "trace-replayer",
            "scale_factor": 1,
            "trace_start_seconds": 1,
            "trace_end_seconds": 10,
        }
    )
    with pytest.raises(SimulationConfigurationError, match="requires trace_start_seconds to be 0"):
        await create_task(request)


@pytest.mark.parametrize("backend", [AIPerfBackend(), TraceReplayerBackend()])
@pytest.mark.asyncio
async def test_backends_validate_error_rate_slo(simulation_root, backend):
    task = task_record(simulation_root, "1234abcd")
    task["simulation"]["backend"] = backend.name
    task["simulation"]["backend_options"] = {"error_rate_slo": 101}
    with pytest.raises(
        SimulationConfigurationError,
        match="error_rate_slo must be a percentage from 0 to 100",
    ):
        await backend.validate(task)


@pytest.mark.asyncio
async def test_persistence_listing_recovery_and_safe_deletion(simulation_root):
    completed = task_record(simulation_root, "11111111")
    completed["created_at"] = "2026-01-01T00:00:00.000Z"
    interrupted = task_record(simulation_root, "22222222", "running")
    interrupted["created_at"] = "2026-01-02T00:00:00.000Z"
    interrupted["model_name"] = "other-model"
    interrupted["endpoint_url"] = "http://inference.example/v1"
    interrupted["prompt"]["dataset"]["name"] = "other-dataset"
    await asyncio.gather(save_task(completed), save_task(interrupted))
    listed = await list_tasks(limit=100)
    assert [task["id"] for task in listed["tasks"]] == ["22222222", "11111111"]
    assert listed["tasks"][0]["logs"] == []
    assert listed["facets"]["models"] == ["model", "other-model"]
    second_page = await list_tasks(offset=1, limit=1)
    assert second_page["offset"] == 1
    assert second_page["limit"] == 1
    assert [task["id"] for task in second_page["tasks"]] == ["11111111"]
    assert (await list_tasks(model="other-model", limit=1))["total"] == 1
    assert (await list_tasks(dataset="other-dataset", limit=1))["total"] == 1
    assert (await list_tasks(endpoint="INFERENCE.EXAMPLE", limit=1))["total"] == 1
    assert (await list_tasks(created_after="2026-01-01T12:00:00+00:00", limit=1))["total"] == 1
    recovered = await load_task("22222222")
    assert recovered["status"] == "failed"
    assert recovered["progress_message"] == "Simulation interrupted by service restart"
    await delete_task("11111111")
    assert not Path(completed["task_dir"]).exists()


def test_trace_path_and_format_validation(simulation_root):
    trace = simulation_root / "traces" / "valid.jsonl"
    trace.write_text(
        '{"timestamp": 1, "input_length": 2, "output_length": 3}\n',
        encoding="utf-8",
    )
    validate_trace(trace, "mooncake_trace")
    assert resolve_trace_path(trace.name) == trace
    outside = simulation_root / "outside.jsonl"
    outside.write_text("{}\n", encoding="utf-8")
    with pytest.raises(SimulationConfigurationError, match="inside"):
        resolve_trace_path("../outside.jsonl")
    lfs = simulation_root / "traces" / "lfs.jsonl"
    lfs.write_text("version https://git-lfs.github.com/spec/v1\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Git LFS pointer"):
        validate_trace(lfs, "mooncake_trace")


def test_timeline_index_and_range_materialization(simulation_root):
    trace = simulation_root / "traces" / "mooncake_trace.jsonl"
    trace.write_text(
        "\n".join(
            json.dumps(
                {
                    "timestamp": timestamp,
                    "input_length": 2,
                    "output_length": 3,
                    "hash_ids": [],
                }
            )
            for timestamp in [0, 500, 1000, 1500, 2000]
        )
        + "\n",
        encoding="utf-8",
    )
    index = build_timeline_index(trace, "mooncake_trace")
    timeline = timeline_response(index, 3)
    assert timeline["duration_seconds"] == 2
    assert timeline["request_count"] == 5
    assert sum(item["request_count"] for item in timeline["bins"]) == 5

    aiperf_slice = simulation_root / "aiperf-slice.jsonl"
    assert materialize_trace_range(trace, aiperf_slice, 0.5, 1.5, "mooncake_trace") == 3
    aiperf_records = [json.loads(line) for line in aiperf_slice.read_text(encoding="utf-8").splitlines()]
    assert [record["timestamp"] for record in aiperf_records] == [0, 500, 1000]

    replayer_slice = simulation_root / "replayer-slice.jsonl"
    materialize_trace_range(
        trace,
        replayer_slice,
        0.5,
        1.5,
        "mooncake_trace",
        timestamps_in_seconds=True,
    )
    replayer_records = [json.loads(line) for line in replayer_slice.read_text(encoding="utf-8").splitlines()]
    assert [record["timestamp"] for record in replayer_records] == [0, 0.5, 1]

    with TestClient(app) as client:
        response = client.get("/api/simulation/trace-datasets/mooncake-arxiv/timeline?bins=50")
    assert response.status_code == 200
    assert response.json()["duration_seconds"] == 2


@pytest.mark.asyncio
async def test_baseten_preset_is_generated_and_materialized(simulation_root):
    result = await download_trace_preset("baseten-synthetic")
    source = Path(result["path"])
    index = build_timeline_index(source, "baseten_trace")
    assert index["request_count"] == 600
    assert index["duration_seconds"] == 599

    selected = simulation_root / "selected.parquet"
    assert (
        materialize_trace_range(
            source,
            selected,
            10,
            20,
            "baseten_trace",
        )
        == 11
    )

    task = task_record(simulation_root, "1234abcd")
    task["prompt"]["trace"].update(
        {
            "path": source.name,
            "format": "baseten_trace",
            "start_seconds": 10,
            "end_seconds": 20,
            "synthesis_speedup_ratio": 2,
        }
    )
    args, _timeout = await AIPerfBackend().command(task)
    assert args[args.index("--custom-dataset-type") + 1] == "baseten_trace"
    assert args[args.index("--replay-speedup") + 1] == "2"
    assert "--synthesis-speedup-ratio" not in args
    assert "--fixed-schedule-start-offset" not in args
    assert "--fixed-schedule-end-offset" not in args
    assert Path(args[args.index("--input-file") + 1]).is_relative_to(Path(task["task_dir"]))

    task["prompt"]["trace"]["synthesis_speedup_ratio"] = 1
    native_args, _timeout = await AIPerfBackend().command(task)
    assert Path(native_args[native_args.index("--input-file") + 1]) == source
    assert native_args[native_args.index("--fixed-schedule-start-offset") + 1] == "10000"
    assert native_args[native_args.index("--fixed-schedule-end-offset") + 1] == "20000"


@pytest.mark.asyncio
async def test_aiperf_weka_public_dataset_command(simulation_root):
    task = task_record(simulation_root, "1234abcd")
    task["scenario"] = "coding"
    task["prompt"]["dataset"].update(
        {
            "name": "weka-claude-code",
            "scenario": "coding",
        }
    )
    task["prompt"]["trace"].update(
        {
            "path": "semianalysis_cc_traces_weka_no_subagents",
            "format": "weka_public_dataset",
            "fixed_schedule": False,
        }
    )
    task["simulation"]["backend_options"] = {
        "random_seed": 42,
        "num_profile_runs": 2,
        "profile_run_cooldown_seconds": 3,
        "concurrency": 4,
        "max_context_length": 262144,
        "trace_idle_gap_cap_seconds": 10,
        "ttft_slo": 0.5,
        "tpot_slo": 0.05,
        "error_rate_slo": 1.5,
    }
    backend = AIPerfBackend()
    await backend.validate(task)
    args, _timeout = await backend.command(task)
    assert args[args.index("--public-dataset") + 1] == ("semianalysis_cc_traces_weka_no_subagents")
    assert args[args.index("--concurrency") + 1] == "4"
    assert args[args.index("--max-context-length") + 1] == "262144"
    assert args[args.index("--trace-idle-gap-cap-seconds") + 1] == "10"
    assert args[args.index("--num-profile-runs") + 1] == "2"
    assert args[args.index("--profile-run-cooldown-seconds") + 1] == "3"
    assert args[args.index("--random-seed") + 1] == "42"
    assert "--ttft-slo" not in args
    assert "--tpot-slo" not in args
    assert "--error-rate-slo" not in args
    assert "--input-file" not in args
    assert "--fixed-schedule" not in args


@pytest.mark.asyncio
async def test_burstgpt_filter_timeline_and_aiperf_command(simulation_root):
    source = simulation_root / "burstgpt.csv"
    source.write_text(
        "Timestamp,Model,Request tokens,Response tokens,Total tokens,Log Type\n"
        "5,ChatGPT,100,20,120,Conversation log\n"
        "7,ChatGPT,200,30,230,API log\n"
        "15,ChatGPT,300,40,340,Conversation log\n",
        encoding="utf-8",
    )
    selected = simulation_root / "traces" / "burstgpt_conversation.csv"
    _transform_downloaded_trace(source, selected, TRACE_PRESETS["burstgpt-conversation"])
    validate_trace(selected, "burst_gpt_trace")
    index = build_timeline_index(selected, "burst_gpt_trace")
    assert index["request_count"] == 2
    assert index["duration_seconds"] == 10
    assert "API log" not in selected.read_text(encoding="utf-8")

    task = task_record(simulation_root, "1234abcd")
    task["prompt"]["trace"].update(
        {
            "path": selected.name,
            "format": "burst_gpt_trace",
        }
    )
    backend = AIPerfBackend()
    await backend.validate(task)
    args, _timeout = await backend.command(task)
    assert args[args.index("--custom-dataset-type") + 1] == "burst_gpt_trace"
    assert args[args.index("--input-file") + 1] == str(selected)


@pytest.mark.asyncio
async def test_task_range_is_persisted_and_drives_duration(simulation_root):
    trace = simulation_root / "traces" / "mooncake_trace.jsonl"
    trace.write_text(
        "\n".join(
            json.dumps(
                {
                    "timestamp": timestamp,
                    "input_length": 2,
                    "output_length": 3,
                    "hash_ids": [],
                }
            )
            for timestamp in [0, 1000, 2000, 3000]
        )
        + "\n",
        encoding="utf-8",
    )
    task = await create_task(
        {
            "name": "range",
            "description": "",
            "scenario": "chat",
            "backend": "aiperf",
            "endpoint_url": "http://127.0.0.1:8000",
            "model_name": "model",
            "trace_dataset": "mooncake-arxiv",
            "trace_path": trace.name,
            "tokenizer": None,
            "duration_seconds": 99,
            "scale_factor": 1,
            "trace_start_seconds": 0.5,
            "trace_end_seconds": 2.5,
            "trace_timeout_seconds": 3600,
            "fixed_schedule": True,
            "stream": True,
            "backend_options": {},
        }
    )
    task["status"] = "cancelled"
    assert task["simulation"]["duration_seconds"] == 2
    assert task["prompt"]["trace"]["start_seconds"] == 0.5
    assert task["prompt"]["trace"]["end_seconds"] == 2.5


@pytest.mark.asyncio
async def test_aiperf_command_uses_native_range_offsets(simulation_root):
    trace = simulation_root / "traces" / "mooncake_trace.jsonl"
    trace.write_text(
        "\n".join(
            json.dumps(
                {
                    "timestamp": timestamp,
                    "input_length": 2,
                    "output_length": 3,
                    "hash_ids": [],
                }
            )
            for timestamp in [0, 500, 1000, 1500, 2000]
        )
        + "\n",
        encoding="utf-8",
    )
    task = task_record(simulation_root, "1234abcd")
    task["simulation"]["backend_options"] = {
        "num_profile_runs": 1,
        "profile_run_cooldown_seconds": 0,
    }
    task["prompt"]["trace"].update({"path": trace.name, "start_seconds": 0.5, "end_seconds": 1.5})
    args, _timeout = await AIPerfBackend().command(task)
    assert Path(args[args.index("--input-file") + 1]) == trace
    assert args[args.index("--fixed-schedule-start-offset") + 1] == "500"
    assert args[args.index("--fixed-schedule-end-offset") + 1] == "1500"
    assert not (Path(task["task_dir"]) / "artifacts" / "aiperf").exists()
    assert "--profile-run-cooldown-seconds" not in args


@pytest.mark.asyncio
async def test_trace_replayer_normalizes_full_mooncake_trace(simulation_root):
    trace = simulation_root / "traces" / "mooncake_trace.jsonl"
    trace.write_text(
        "\n".join(
            json.dumps(
                {
                    "timestamp": timestamp,
                    "input_length": 2,
                    "output_length": 3,
                    "hash_ids": [],
                }
            )
            for timestamp in [0, 500, 1000]
        )
        + "\n",
        encoding="utf-8",
    )
    task = task_record(simulation_root, "1234abcd")
    task["prompt"]["trace"].update({"path": trace.name, "start_seconds": 0, "end_seconds": None})
    selected = await _execution_trace_path(task, "trace-replayer", mooncake_timestamps_in_seconds=True)
    records = [json.loads(line) for line in selected.read_text(encoding="utf-8").splitlines()]
    assert [record["timestamp"] for record in records] == [0, 0.5, 1]


@pytest.mark.asyncio
async def test_trace_replayer_materializes_end_only_range(simulation_root):
    trace = simulation_root / "traces" / "mooncake_trace.jsonl"
    trace.write_text(
        "\n".join(
            json.dumps(
                {
                    "timestamp": timestamp,
                    "input_length": 2,
                    "output_length": 3,
                    "hash_ids": [],
                }
            )
            for timestamp in [0, 500, 1000, 1500, 2000]
        )
        + "\n",
        encoding="utf-8",
    )
    task = task_record(simulation_root, "1234abcd")
    task["simulation"]["backend"] = "trace-replayer"
    task["prompt"]["trace"].update({"path": trace.name, "start_seconds": 0, "end_seconds": 1.5})
    selected = await _execution_trace_path(task, "trace-replayer", mooncake_timestamps_in_seconds=True)
    records = [json.loads(line) for line in selected.read_text(encoding="utf-8").splitlines()]
    assert [record["timestamp"] for record in records] == [0, 0.5, 1, 1.5]


@pytest.mark.asyncio
async def test_process_cancellation_and_runner_cancellation_terminate_child(simulation_root):
    context = RunContext(
        cancel_event=asyncio.Event(),
        log=lambda _message: None,
        progress=lambda _percent, _message: None,
    )
    running = asyncio.create_task(
        execute_command(
            sys.executable,
            ["-c", "import time; time.sleep(60)"],
            simulation_root / "cancel",
            60,
            context,
        )
    )
    await asyncio.sleep(0.1)
    context.cancel_event.set()
    with pytest.raises(SimulationCancelledError):
        await running
    assert context.process is None

    context = RunContext(
        cancel_event=asyncio.Event(),
        log=lambda _message: None,
        progress=lambda _percent, _message: None,
    )
    running = asyncio.create_task(
        execute_command(
            sys.executable,
            ["-c", "import time; time.sleep(60)"],
            simulation_root / "runner-cancel",
            60,
            context,
        )
    )
    await asyncio.sleep(0.1)
    process = context.process
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    assert process is not None and process.returncode is not None


@pytest.mark.asyncio
async def test_trace_replayer_schedule_drift_statistics(simulation_root):
    task = task_record(simulation_root, "1234abcd")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    stdout = artifacts / "stdout.log"
    stderr = artifacts / "stderr.log"
    stdout.write_text("", encoding="utf-8")
    stderr.write_text("", encoding="utf-8")
    (artifacts / "summary.json").write_text(
        json.dumps(
            {
                "requests_total": "2",
                "requests_success": "1",
                "output_tokens_total": "64",
                "duration_ms": "2000",
            }
        ),
        encoding="utf-8",
    )
    (artifacts / "requests.jsonl").write_text(
        '{"input_length": "128", "output_length": "32", "status": "200", "s_time": "100", "s_time_drift": "1.5", "e_time": "500", "first_token_time": "50", "avg_time_between_tokens": "10"}\n'
        '{"input_length": "256", "output_length": "64", "status": "500", "s_time": "750", "s_time_drift": "3.5", "e_time": "1500", "first_token_time": "100", "avg_time_between_tokens": "20"}\n',
        encoding="utf-8",
    )
    now = datetime.now(UTC)
    result = await TraceReplayerBackend().parse(
        task,
        CommandResult(0, now, now, stdout, stderr),
        "test",
    )
    assert result["summary"]["total_input_tokens"] == 384
    assert result["summary"]["failed_requests"] == 1
    assert result["summary"]["drift"]["mean_ms"] == 2.5
    assert result["summary"]["drift"]["p95_ms"] == 3.5
    assert sum(item["arrived_requests"] for item in result["summary"]["completion_timeline"]) == 2
    assert sum(item["completed_requests"] for item in result["summary"]["completion_timeline"]) == 2
    assert sum(item["successful_requests"] for item in result["summary"]["completion_timeline"]) == 1
    assert sum(item["failed_requests"] for item in result["summary"]["completion_timeline"]) == 1
    assert result["summary"]["status_code_breakdown"] == [{"status_code": 500, "count": 1, "percentage": 100}]
    assert result["summary"]["completion_timeline"][-1]["cumulative_arrived"] == 2
    assert result["summary"]["completion_timeline"][-1]["cumulative_completed"] == 2
    latency_timeline = result["summary"]["latency_timeline"]
    assert sum(item["request_count"] for item in latency_timeline) == 2
    assert [item["average_latency_ms"] for item in latency_timeline if item["request_count"]] == [
        400,
        750,
    ]
    assert sum(item["request_count"] for item in result["summary"]["ttft_timeline"]) == 2
    assert sum(item["request_count"] for item in result["summary"]["tpot_timeline"]) == 2
    throughput_timeline = result["summary"]["throughput_timeline"]
    assert sum(item["arrived_requests"] for item in throughput_timeline) == 2
    assert sum(item["completed_requests"] for item in throughput_timeline) == 2
    assert sum(item["output_tokens"] for item in throughput_timeline) == 96
    error_timeline = result["summary"]["error_timeline"]
    assert sum(item["failed_requests"] for item in error_timeline) == 1
    assert error_timeline[-1]["cumulative_failures"] == 1


@pytest.mark.asyncio
async def test_aiperf_parser_preserves_streaming_metrics_and_ignores_warmup(simulation_root):
    task = task_record(simulation_root, "aiperf01")
    artifacts = Path(task["task_dir"]) / "artifacts" / "aiperf"
    artifacts.mkdir(parents=True)
    stdout = artifacts / "stdout.log"
    stderr = artifacts / "stderr.log"
    stdout.write_text("", encoding="utf-8")
    stderr.write_text("", encoding="utf-8")
    (artifacts / "profile_export_aiperf.json").write_text(
        json.dumps(
            {
                "schema_version": "1.4",
                "request_count": {"unit": "requests", "avg": 1},
                "error_request_count": {"unit": "requests", "avg": 1},
                "benchmark_duration": {"unit": "sec", "avg": 2},
                "request_throughput": {"unit": "requests/sec", "avg": 1},
                "output_token_throughput": {"unit": "tokens/sec", "avg": 5},
                "input_token_throughput": {"unit": "tokens/sec", "avg": 10},
                "total_token_throughput": {"unit": "tokens/sec", "avg": 15},
                "request_error_rate": {"unit": "%", "avg": 50},
                "effective_concurrency": {"unit": "requests", "avg": 1.5},
                "total_isl": {"unit": "tokens", "avg": 20},
                "total_osl": {"unit": "tokens", "avg": 10},
                "request_latency": {"unit": "ms", "avg": 120, "p50": 110, "count": 1},
                "time_to_first_token": {
                    "unit": "ms",
                    "avg": 30,
                    "p50": 28,
                    "p99": 40,
                    "count": 1,
                },
                "inter_token_latency": {
                    "unit": "ms",
                    "avg": 8,
                    "p50": 7,
                    "p99": 11,
                    "count": 1,
                },
                "replay_sched_lag_p50": {"unit": "ms", "avg": 2},
                "replay_sched_lag_p90": {"unit": "ms", "avg": 4},
                "replay_sched_lag_p99": {"unit": "ms", "avg": 6},
            }
        ),
        encoding="utf-8",
    )
    records = [
        {
            "metadata": {
                "benchmark_phase": "profiling",
                "request_start_ns": 1_000_000_000,
                "request_end_ns": 1_120_000_000,
            },
            "metrics": {
                "request_latency": {"value": 120, "unit": "ms"},
                "time_to_first_token": {"value": 30, "unit": "ms"},
                "inter_token_latency": {"value": 8, "unit": "ms"},
                "input_sequence_length": {"value": 20, "unit": "tokens"},
                "output_sequence_length": {"value": 10, "unit": "tokens"},
            },
        },
        {
            "metadata": {
                "benchmark_phase": "profiling",
                "request_start_ns": 2_000_000_000,
                "request_end_ns": 2_050_000_000,
            },
            "metrics": {},
            "error": {"code": 503, "message": "unavailable"},
        },
        {
            "metadata": {
                "benchmark_phase": "warmup",
                "request_start_ns": 500_000_000,
                "request_end_ns": 600_000_000,
            },
            "metrics": {
                "request_latency": {"value": 100, "unit": "ms"},
                "input_sequence_length": {"value": 999, "unit": "tokens"},
                "output_sequence_length": {"value": 999, "unit": "tokens"},
            },
        },
    ]
    (artifacts / "profile_export.jsonl").write_text(
        "".join(f"{json.dumps(record)}\n" for record in records),
        encoding="utf-8",
    )

    now = datetime.now(UTC)
    result = await AIPerfBackend().parse(
        task,
        CommandResult(0, now, now, stdout, stderr),
        "0.12.0",
    )
    summary = result["summary"]
    assert summary["total_requests"] == 2
    assert summary["successful_requests"] == 1
    assert summary["failed_requests"] == 1
    assert summary["total_input_tokens"] == 20
    assert summary["total_output_tokens"] == 10
    assert summary["ttft"]["mean_ms"] == 30
    assert summary["ttft"]["count"] == 1
    assert summary["tpot"]["p99_ms"] == 11
    assert summary["input_throughput_tps"] == 10
    assert summary["total_throughput_tps"] == 15
    assert summary["effective_concurrency"] == 1.5
    assert summary["drift"] == {"p50_ms": 2, "p90_ms": 4, "p99_ms": 6}
    assert sum(item["arrived_requests"] for item in summary["completion_timeline"]) == 2
    assert result["warnings"] == []


@pytest.mark.asyncio
async def test_aiperf_parser_reports_non_streaming_metrics_as_unavailable(simulation_root):
    task = task_record(simulation_root, "aiperf02")
    task["simulation"]["stream"] = False
    artifacts = Path(task["task_dir"]) / "artifacts" / "aiperf"
    artifacts.mkdir(parents=True)
    stdout = artifacts / "stdout.log"
    stderr = artifacts / "stderr.log"
    stdout.write_text("", encoding="utf-8")
    stderr.write_text("", encoding="utf-8")
    (artifacts / "profile_export_aiperf.json").write_text(
        json.dumps(
            {
                "schema_version": "1.4",
                "request_count": {"unit": "requests", "avg": 7},
                "error_request_count": {"unit": "requests", "avg": 2},
                "total_isl": {"unit": "tokens", "avg": 70},
                "total_osl": {"unit": "tokens", "avg": 21},
                "request_latency": {"unit": "ms", "avg": 100},
            }
        ),
        encoding="utf-8",
    )

    now = datetime.now(UTC)
    result = await AIPerfBackend().parse(
        task,
        CommandResult(0, now, now, stdout, stderr),
        "0.12.0",
    )
    summary = result["summary"]
    assert summary["total_requests"] == 9
    assert summary["successful_requests"] == 7
    assert summary["failed_requests"] == 2
    assert summary["total_input_tokens"] == 70
    assert summary["total_output_tokens"] == 21
    assert summary["ttft"] is None
    assert summary["tpot"] is None
    assert "non-streaming responses" in result["warnings"][0]


def test_live_completion_timeline_ignores_partial_record(simulation_root):
    task = task_record(simulation_root, "1234abcd", "running")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    (artifacts / "requests.jsonl").write_text(
        '{"status":"200","s_time":"100","e_time":"500"}\n{"status":"200","s_time":"750"',
        encoding="utf-8",
    )

    timeline = live_completion_timeline_from_artifacts(task)

    assert sum(point["arrived_requests"] for point in timeline) == 1
    assert sum(point["completed_requests"] for point in timeline) == 1


def test_live_summary_reports_current_metrics(simulation_root):
    task = task_record(simulation_root, "1234abcd", "running")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    (artifacts / "requests.jsonl").write_text(
        '{"input_length":"128","output_length":"20","status":"200","s_time":"0",'
        '"e_time":"1000","first_token_time":"100","avg_time_between_tokens":"10"}\n'
        '{"input_length":"128","output_length":"40","status":"200","s_time":"1000",'
        '"e_time":"2000","first_token_time":"300","avg_time_between_tokens":"30"}\n',
        encoding="utf-8",
    )

    summary = live_summary_from_artifacts(task)

    assert summary["throughput_rps"] == 1
    assert summary["throughput_tps"] == 30
    assert summary["total_requests"] == 2
    assert summary["successful_requests"] == 2
    assert summary["failed_requests"] == 0
    assert summary["success_rate"] == 100
    assert summary["ttft"]["mean_ms"] == 200
    assert summary["tpot"]["mean_ms"] == 20


def test_live_summary_derives_trace_tpot_from_total_time(simulation_root):
    task = task_record(simulation_root, "1234abcd", "running")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    (artifacts / "requests.jsonl").write_text(
        '{"output_length":"20","status":"200","s_time":"0","e_time":"1000",'
        '"first_token_time":"100","total_time":"200"}\n',
        encoding="utf-8",
    )

    summary = live_summary_from_artifacts(task)

    assert summary["tpot"]["mean_ms"] == 10


def test_live_summary_reports_error_timeline(simulation_root):
    task = task_record(simulation_root, "1234abcd", "running")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    (artifacts / "requests.jsonl").write_text(
        '{"output_length":"20","status":"200","s_time":"0","e_time":"1000"}\n'
        '{"output_length":"0","status":"429","s_time":"1000","e_time":"2000"}\n',
        encoding="utf-8",
    )

    summary = live_summary_from_artifacts(task)

    assert summary["throughput_timeline"]
    assert sum(point["failed_requests"] for point in summary["error_timeline"]) == 1
    assert summary["error_timeline"][-1]["cumulative_failures"] == 1
    assert summary["error_timeline"][-1]["error_rate_percent"] == 50


def test_status_code_breakdown_supports_arbitrary_codes(simulation_root):
    task = task_record(simulation_root, "1234abcd", "completed")
    task["simulation"]["backend"] = "trace-replayer"
    artifacts = Path(task["task_dir"]) / "artifacts" / "trace-replayer"
    artifacts.mkdir(parents=True)
    (artifacts / "requests.jsonl").write_text(
        '{"status":"200"}\n'
        '{"status":"401"}\n'
        '{"status":"418","error_message":"teapot rejected request",'
        '"s_time":"1000","e_time":"1250","input_length":"12","output_length":"0"}\n'
        '{"status":"429"}\n'
        '{"status":"500"}\n'
        '{"status":"503"}\n'
        '{"error":"connection reset"}\n',
        encoding="utf-8",
    )

    breakdown = status_code_breakdown_from_artifacts(task)

    assert [item["status_code"] for item in breakdown] == [401, 418, 429, 500, 503, None]
    assert all(item["count"] == 1 for item in breakdown)
    assert sum(item["percentage"] for item in breakdown) == pytest.approx(100)
    assert response_code_issues_from_artifacts(task, 418) == {
        "total": 1,
        "issues": [
            {
                "request_number": 3,
                "request_id": None,
                "status_code": 418,
                "error": "teapot rejected request",
                "started_at_seconds": 1,
                "latency_ms": 250,
                "input_tokens": 12,
                "output_tokens": 0,
            }
        ],
    }
    assert response_code_issues_from_artifacts(task, 418, offset=1, limit=1) == {
        "total": 1,
        "issues": [],
    }
