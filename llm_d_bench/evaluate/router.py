"""Evaluate ready deployments with the local llm-d-benchmark CLI."""

from __future__ import annotations

import asyncio
import json
import os
import signal
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from llm_d_bench.cluster import deployment_runtime_overrides
from llm_d_bench.deploy.application import deployment_run_manager
from llm_d_bench.deploy.configuration_adapter import configuration_checksum
from llm_d_bench.deploy.contracts import DeployableConfiguration, DeploymentRunCreateRequest, DeploymentStatus
from llm_d_bench.evaluate.models import EvaluationCreateRequest, SourceSpec
from llm_d_bench.evaluate.source import discover_guides, resolve_source
from llm_d_bench.utils.shell import spawn, which

router = APIRouter(prefix="/api/v1/evaluate", tags=["evaluate"])
_store = deployment_run_manager.store
_root = Path(os.environ.get("LLM_D_BENCH_ROOT", "/root/wenxin/llm-d-benchmark")).resolve()
_runs_directory = Path(os.environ.get("LLM_D_BENCH_EVALUATE_STORE", "/root/.llm_d_bench/run_store/evaluate")).resolve()
_benchmark_directory = _runs_directory / "runs"
_workflow_directory = _runs_directory / "workflows"
_benchmark_directory.mkdir(parents=True, exist_ok=True)
_workflow_directory.mkdir(parents=True, exist_ok=True)
_tasks: dict[str, asyncio.Task[None]] = {}
_workflow_tasks: dict[str, asyncio.Task[None]] = {}


class EvaluateRunRequest(BaseModel):
    deployment_execution_id: str = Field(min_length=1)
    cluster_session_id: str | None = Field(default=None, min_length=36, max_length=36)
    specification_file: str = Field(default="guides/optimized-baseline", min_length=1, max_length=500)
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    parallelism: int = Field(default=1, ge=1, le=32)
    wait_timeout_seconds: int = Field(default=7200, ge=1, le=14400)


class EvaluateWorkflowRequest(BaseModel):
    model: str = Field(min_length=1, max_length=300)
    cluster_session_id: str = Field(min_length=36, max_length=36)
    replicas: int = Field(default=1, ge=1, le=32)
    tensor_parallel_size: int = Field(default=1, ge=1, le=16)
    image: str = Field(default="", max_length=500)
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    parallelism: int = Field(default=1, ge=1, le=32)


def _baseline_key(workload, runtime) -> str:
    payload = {
        "model": workload.model,
        "replicas": workload.replicas,
        "tensor_parallel_size": workload.tensor_parallel_size,
        "image": runtime.build_image_name if runtime.image_mode == "build-from-source" else runtime.image,
        "mount_path": workload.mount_path,
        "benchmark": workload.benchmark.model_dump(mode="json"),
    }
    return configuration_checksum(payload)


def _evaluation_cases(request: EvaluationCreateRequest) -> list[dict]:
    cases: list[dict] = []
    baseline_ids: dict[str, str] = {}
    for ordinal, workload in enumerate(request.workloads):
        baseline_id = None
        if workload.include_baseline:
            key = _baseline_key(workload, request.runtime)
            baseline_id = baseline_ids.get(key)
            if baseline_id is None:
                baseline_id = f"baseline-{len(baseline_ids) + 1}"
                baseline_ids[key] = baseline_id
                cases.append({
                    "id": baseline_id, "kind": "baseline", "status": "queued", "workload_ids": [workload.id],
                    "spec": workload.model_dump(mode="json"), "deployment_run_id": None, "evaluation_run_id": None,
                })
            else:
                next(item for item in cases if item["id"] == baseline_id)["workload_ids"].append(workload.id)
        cases.append({
            "id": f"guide-{ordinal + 1}", "kind": "guide", "status": "queued", "workload_ids": [workload.id],
            "baseline_case_id": baseline_id, "spec": workload.model_dump(mode="json"),
            "deployment_run_id": None, "evaluation_run_id": None,
        })
    return cases


def _case_configuration(workflow: dict, case: dict) -> DeployableConfiguration:
    spec = case["spec"]
    runtime = workflow["runtime"]
    image = runtime["build_image_name"] if runtime["image_mode"] == "build-from-source" else runtime["image"]
    provider = "baseline-vllm" if case["kind"] == "baseline" else spec["guide"]
    decode = {
        "replicaCount": spec["decode_replicas"] or spec["replicas"],
        "tensorParallelSize": spec["decode_tensor_parallel_size"] or spec["tensor_parallel_size"],
    }
    content = {
        "model": {"name": spec["model"]},
        "decode": decode,
        "runtime": {
            "image": image,
            "imageMode": runtime["image_mode"],
            "buildSourceUrl": runtime["build_source_url"],
            "mountPath": spec["mount_path"],
            "environment": {
                "HTTP_PROXY": runtime["http_proxy"], "HTTPS_PROXY": runtime["https_proxy"], "NO_PROXY": runtime["no_proxy"],
            },
        },
        "customParameters": spec["custom_parameters"],
        "guideVariant": spec.get("guide_variant") or None,
    }
    if spec["guide"] == "pd-disaggregation":
        content["prefill"] = {
            "replicaCount": spec["prefill_replicas"],
            "tensorParallelSize": spec["prefill_tensor_parallel_size"],
        }
    return DeployableConfiguration(
        type=provider, provider_ref=provider, format="helm", content=content,
        checksum=configuration_checksum(content),
        provenance={"evaluation_id": workflow["id"], "evaluation_case_id": case["id"]},
    )


def _benchmark_specification(case: dict) -> str:
    configured = os.environ.get("LLM_D_BENCH_SPECIFICATION_FILE")
    if configured:
        return configured
    if case["kind"] == "baseline":
        return "guides/optimized-baseline"
    return f"guides/{case['spec']['guide']}"


def _ready_deployment_case(workflow_id: str, evaluation_case: dict):
    candidate_run_ids = []
    for run in sorted(_store.list_runs(), key=lambda item: item.created_at, reverse=True):
        if any(
            item.create_request.provenance.get("evaluation_id") == workflow_id
            and item.create_request.provenance.get("evaluation_case_id") == evaluation_case["id"]
            for item in run.cases
        ):
            candidate_run_ids.append(run.id)
    for run_id in candidate_run_ids:
        if not run_id:
            continue
        deployment = _store.get_run(run_id)
        if deployment is None:
            continue
        ready_cases = [
            item for item in deployment.cases
            if item.status.value == "ready" and item.execution_id
            and (execution := _store.get_execution(item.execution_id)) is not None
            and execution.status == DeploymentStatus.READY
        ]
        ready_case = max(ready_cases, key=lambda item: item.attempt, default=None)
        if ready_case is not None:
            return deployment, ready_case
    return None, None


def _restore_deployment_links(workflow: dict) -> bool:
    """Reconnect Guide deployments that were started outside the workflow task."""
    changed = False
    for evaluation_case in workflow.get("cases", []):
        matching_runs = [
            run
            for run in _store.list_runs()
            if any(
                case.create_request.provenance.get("evaluation_id") == workflow["id"]
                and case.create_request.provenance.get("evaluation_case_id") == evaluation_case["id"]
                for case in run.cases
            )
        ]
        if not matching_runs:
            continue
        deployment = max(matching_runs, key=lambda run: run.created_at)
        matching_cases = [
            case
            for case in deployment.cases
            if case.create_request.provenance.get("evaluation_id") == workflow["id"]
            and case.create_request.provenance.get("evaluation_case_id") == evaluation_case["id"]
        ]
        latest_case = max(matching_cases, key=lambda case: case.attempt, default=None)
        if latest_case is None:
            continue
        updates = {
            "deployment_run_id": deployment.id,
            "deployment_case_id": latest_case.id,
            "execution_id": latest_case.execution_id,
        }
        if evaluation_case.get("status") in {"queued", "deploying", "failed"}:
            updates["status"] = latest_case.status.value
        if any(evaluation_case.get(key) != value for key, value in updates.items()):
            evaluation_case.update(updates)
            changed = True
    return changed


async def _wait_for_deployment(run_id: str) -> tuple[object, object]:
    while True:
        deployment = _store.get_run(run_id)
        if deployment is None:
            raise ValueError("deployment run is no longer available")
        ready = next((item for item in deployment.cases if item.status.value == "ready" and item.execution_id), None)
        if ready:
            return deployment, ready
        if deployment.status.value in {"failed", "cancelled", "cleaned"}:
            detail = next((item.failure.detail for item in deployment.cases if item.failure and item.failure.detail), None)
            raise ValueError(detail or f"deployment ended with status {deployment.status.value}")
        await asyncio.sleep(3)


async def _wait_for_benchmark(run_id: str) -> dict:
    while True:
        benchmark = _get("benchmark", run_id)
        if benchmark is None:
            raise ValueError("benchmark run is no longer available")
        if benchmark["status"] in {"succeeded", "failed", "cancelled"}:
            return benchmark
        await asyncio.sleep(3)


def _comparison_report(workflow: dict) -> dict:
    by_id = {case["id"]: case for case in workflow["cases"]}
    comparisons = []
    for case in workflow["cases"]:
        if case["kind"] != "guide":
            continue
        baseline = by_id.get(case.get("baseline_case_id"))
        guide_metrics = case.get("metrics") or {}
        baseline_metrics = baseline.get("metrics") if baseline else {}
        comparisons.append({
            "workload_id": case["workload_ids"][0],
            "guide": case["spec"]["guide"],
            "guide_case_id": case["id"],
            "baseline_case_id": case.get("baseline_case_id"),
            "guide_metrics": guide_metrics,
            "baseline_metrics": baseline_metrics or {},
            "delta_percent": {
                metric: round((guide_metrics[metric] - baseline_metrics[metric]) / baseline_metrics[metric] * 100, 2)
                for metric in ("throughput_tps", "throughput_rps", "ttft_ms", "tpot_ms")
                if isinstance(guide_metrics.get(metric), (int, float)) and isinstance((baseline_metrics or {}).get(metric), (int, float)) and baseline_metrics[metric]
            },
        })
    return {"generated_at": _now(), "comparisons": comparisons}


async def _execute_evaluation(workflow_id: str) -> None:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        return
    workflow["status"] = "running"
    workflow["started_at"] = workflow.get("started_at") or _now()
    _save(workflow)
    try:
        for case in workflow["cases"]:
            if case["status"] == "succeeded":
                continue
            deployment = None
            ready_case = None
            owns_deployment = False
            benchmark_succeeded = False
            if case.get("deployment_run_id"):
                deployment = _store.get_run(case["deployment_run_id"])
                if deployment is not None:
                    ready_cases = [
                        item for item in deployment.cases
                        if item.status.value == "ready" and item.execution_id
                        and (execution := _store.get_execution(item.execution_id)) is not None
                        and execution.status == DeploymentStatus.READY
                    ]
                    ready_case = max(ready_cases, key=lambda item: item.attempt, default=None)
                    if ready_case is not None:
                        case.update(status="benchmarking", deployment_case_id=ready_case.id, execution_id=ready_case.execution_id, error=None)
                    elif deployment.status.value not in {"failed", "cancelled", "cleaned"}:
                        deployment_run_manager.resume_run(deployment.id)
                        case.update(status="deploying", error=None)
                        _save(workflow)
                        _deployment, ready_case = await _wait_for_deployment(deployment.id)
                        case.update(status="benchmarking", deployment_case_id=ready_case.id, execution_id=ready_case.execution_id)
            if ready_case is None:
                case.update(status="deploying", started_at=_now(), error=None)
            workflow["active_case_id"] = case["id"]
            _save(workflow)
            try:
                if ready_case is None:
                    configuration = _case_configuration(workflow, case)
                    deployment = await deployment_run_manager.start_run(DeploymentRunCreateRequest(
                        configurations=[configuration],
                        provenance={
                            "cluster_session_id": workflow["cluster_session_id"],
                            "deployment_source": {"resolved_repository": workflow["source"]["resolved_root"]},
                            "evaluate_workflow": True,
                        },
                    ))
                    owns_deployment = True
                    case["deployment_run_id"] = deployment.id
                    _save(workflow)
                    _deployment, ready_case = await _wait_for_deployment(deployment.id)
                    case.update(status="benchmarking", deployment_case_id=ready_case.id, execution_id=ready_case.execution_id)
                _save(workflow)
                benchmark_spec = case["spec"]["benchmark"]
                benchmark = await create_run(EvaluateRunRequest(
                    deployment_execution_id=ready_case.execution_id,
                    specification_file=_benchmark_specification(case),
                    harness=benchmark_spec["harness"], workload=benchmark_spec["workload"],
                    parallelism=benchmark_spec["parallelism"], wait_timeout_seconds=benchmark_spec["wait_timeout_seconds"],
                ))
                case["evaluation_run_id"] = benchmark["id"]
                _save(workflow)
                result = await _wait_for_benchmark(benchmark["id"])
                case.update(status=result["status"], metrics=result.get("metrics", {}), result_output=result.get("output"), error=result.get("error"), finished_at=_now())
                _save(workflow)
                if result["status"] != "succeeded":
                    raise ValueError(result.get("error") or f"case {case['id']} failed")
                benchmark_succeeded = True
            finally:
                if owns_deployment and benchmark_succeeded and deployment is not None and ready_case is not None:
                    try:
                        await deployment_run_manager.worker_for_run(deployment.id).clean_case(deployment.id, ready_case.id)
                    except ValueError as cleanup_error:
                        case["cleanup_error"] = str(cleanup_error)
                        _save(workflow)
        workflow.update(status="succeeded", report=_comparison_report(workflow), active_case_id=None, finished_at=_now())
    except asyncio.CancelledError:
        workflow.update(status="cancelled", active_case_id=None, finished_at=_now())
        raise
    except Exception as error:
        active = next((case for case in workflow["cases"] if case["id"] == workflow.get("active_case_id")), None)
        if active and active["status"] not in {"failed", "cancelled"}:
            active.update(status="failed", error=str(error), finished_at=_now())
        workflow.update(status="failed", error=str(error), active_case_id=None, finished_at=_now())
    finally:
        _save(workflow)
        _workflow_tasks.pop(workflow_id, None)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _identifier(value: str) -> str:
    try:
        parsed = UUID(value)
    except ValueError as error:
        raise ValueError("evaluate run id is invalid") from error
    if str(parsed) != value:
        raise ValueError("evaluate run id is invalid")
    return value


def _directory(kind: str) -> Path:
    if kind == "benchmark":
        return _benchmark_directory
    if kind == "workflow":
        return _workflow_directory
    raise ValueError("evaluate record kind is invalid")


def _path(kind: str, run_id: str) -> Path:
    path = (_directory(kind) / f"{_identifier(run_id)}.json").resolve()
    if path.parent != _directory(kind):
        raise ValueError("evaluate run path is invalid")
    return path


def _save(record: dict) -> None:
    path = _path(record["kind"], record["id"])
    temporary = path.with_suffix(f".{uuid4()}.tmp")
    temporary.write_text(json.dumps(record, ensure_ascii=True, indent=2), encoding="utf-8")
    os.replace(temporary, path)


def _get(kind: str, run_id: str) -> dict | None:
    path = _path(kind, run_id)
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None


def _records(kind: str) -> list[dict]:
    return [record for path in _directory(kind).glob("*.json") if (record := _get(kind, path.stem))]


def _migrate_legacy_records() -> None:
    for path in _runs_directory.glob("*.json"):
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
            record["kind"] = "workflow" if "deployment_run_id" in record else "benchmark"
            _save(record)
            path.unlink()
        except (OSError, ValueError, json.JSONDecodeError):
            continue


_migrate_legacy_records()


def _metric_summary(result_root: Path) -> dict:
    summaries = list(result_root.rglob("summary_lifecycle_metrics.json"))
    if not summaries:
        return {}
    payload = json.loads(max(summaries, key=lambda item: item.stat().st_mtime).read_text(encoding="utf-8"))
    successes = payload.get("successes") or {}
    latency = successes.get("latency") or {}
    throughput = successes.get("throughput") or {}
    return {
        "throughput_tps": throughput.get("output_tokens_per_sec"),
        "throughput_rps": throughput.get("requests_per_sec"),
        "ttft_ms": _seconds_to_ms((latency.get("time_to_first_token") or {}).get("median")),
        "tpot_ms": _seconds_to_ms((latency.get("inter_token_latency") or {}).get("median")),
        "benchmark_time_seconds": payload.get("benchmark_time_seconds"),
        "summary_path": str(summaries[-1]),
    }


def _seconds_to_ms(value):
    return round(float(value) * 1000, 3) if isinstance(value, (int, float)) else None


def _cli() -> str:
    candidate = _root / ".venv/bin/llmdbenchmark"
    return str(candidate) if candidate.is_file() else which("llmdbenchmark") or ""


def _execution_model(execution) -> str:
    if execution.endpoint and execution.endpoint.model_ref:
        return execution.endpoint.model_ref
    for artifact in execution.configuration_artifacts:
        try:
            model = json.loads(artifact.content or "{}").get("model") or {}
            if isinstance(model.get("name"), str) and model["name"]:
                return model["name"]
        except json.JSONDecodeError:
            continue
    raise ValueError("deployment execution does not define a benchmark model")


async def _terminate_process_group(process: asyncio.subprocess.Process) -> None:
    if process.returncode is not None:
        return
    os.killpg(process.pid, signal.SIGTERM)
    try:
        await asyncio.wait_for(process.wait(), timeout=10)
    except TimeoutError:
        os.killpg(process.pid, signal.SIGKILL)
        await process.wait()


async def _execute(run_id: str) -> None:
    run = _get("benchmark", run_id)
    if run is None:
        return
    run.update(status="running", started_at=_now())
    _save(run)
    process: asyncio.subprocess.Process | None = None
    try:
        execution = _store.get_execution(run["deployment_execution_id"])
        if execution is None or execution.status != DeploymentStatus.READY or execution.endpoint is None:
            raise ValueError("deployment execution is not ready for evaluation")
        session_id = execution.provenance.get("cluster_session_id")
        environment = {**os.environ, **deployment_runtime_overrides(session_id)} if session_id else dict(os.environ)
        cli = _cli()
        if not cli:
            raise ValueError("local llmdbenchmark CLI is not installed")
        output = _root / ".prism-evaluate-results" / run_id
        output.mkdir(parents=True, exist_ok=True)
        command = [
            cli, "--spec", run["specification_file"], "run", "--endpoint-url", execution.endpoint.url, "--model", _execution_model(execution),
            "--namespace", execution.namespace or "default", "--kubeconfig", environment.get("KUBECONFIG", ""),
            "--harness", run["harness"], "--workload", run["workload"], "--parallelism", str(run["parallelism"]),
            "--wait-timeout", str(run["wait_timeout_seconds"]), "--output", str(output),
        ]
        if not environment.get("KUBECONFIG"):
            command = [item for item in command if item != "--kubeconfig" and item != ""]
        process = await spawn(
            command,
            cwd=str(_root),
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
        stdout, stderr = await process.communicate()
        run["command"] = ["llmdbenchmark", "--spec", run["specification_file"], "run", "--endpoint-url", "<deployment-endpoint>", "--model", _execution_model(execution), "--namespace", execution.namespace or "default", "--harness", run["harness"], "--workload", run["workload"]]
        run["output"] = str(output)
        run["stdout"] = stdout.decode(errors="replace")[-12000:]
        run["stderr"] = stderr.decode(errors="replace")[-12000:]
        if process.returncode:
            raise RuntimeError(run["stderr"] or run["stdout"] or "llmdbenchmark failed")
        run.update(status="succeeded", metrics=_metric_summary(output), finished_at=_now())
    except asyncio.CancelledError:
        if process is not None and process.returncode is None:
            await _terminate_process_group(process)
        run.update(status="cancelled", finished_at=_now())
        raise
    except Exception as error:
        run.update(status="failed", error=str(error), finished_at=_now())
    finally:
        _save(run)
        _tasks.pop(run_id, None)


async def _execute_workflow(workflow_id: str) -> None:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        return
    try:
        while True:
            deployment = _store.get_run(workflow["deployment_run_id"])
            if deployment is None:
                raise ValueError("deployment run is no longer available")
            ready_case = next((case for case in deployment.cases if case.status.value == "ready" and case.execution_id), None)
            if ready_case:
                evaluation_id = workflow.get("evaluation_run_id")
                if not evaluation_id:
                    evaluation = await create_run(EvaluateRunRequest(
                        deployment_execution_id=ready_case.execution_id,
                        harness=workflow["harness"], workload=workflow["workload"], parallelism=workflow["parallelism"],
                    ))
                    evaluation_id = evaluation["id"]
                    workflow.update(status="benchmarking", evaluation_run_id=evaluation_id)
                    _save(workflow)
                while True:
                    evaluated = _get("benchmark", evaluation_id)
                    if evaluated is None:
                        raise ValueError("evaluation run is no longer available")
                    if evaluated and evaluated["status"] in {"succeeded", "failed", "cancelled"}:
                        workflow.update(status=evaluated["status"], metrics=evaluated.get("metrics", {}), error=evaluated.get("error"), finished_at=_now())
                        return
                    await asyncio.sleep(3)
            if deployment.status.value in {"failed", "cancelled", "cleaned"}:
                raise ValueError(f"deployment ended with status {deployment.status.value}")
            await asyncio.sleep(3)
    except asyncio.CancelledError:
        workflow.update(status="cancelled", finished_at=_now())
        raise
    except Exception as error:
        workflow.update(status="failed", error=str(error), finished_at=_now())
    finally:
        _save(workflow)
        _workflow_tasks.pop(workflow_id, None)


@router.post("/runs", status_code=202)
async def create_run(request: EvaluateRunRequest) -> dict:
    execution = _store.get_execution(request.deployment_execution_id)
    if execution is None:
        raise HTTPException(status_code=404, detail="deployment execution not found")
    if execution.status != DeploymentStatus.READY or execution.endpoint is None:
        raise HTTPException(status_code=409, detail="deployment execution must be ready before evaluation")
    session_id = execution.provenance.get("cluster_session_id")
    if request.cluster_session_id and request.cluster_session_id != session_id:
        raise HTTPException(status_code=409, detail="evaluation session must match the deployment session")
    try:
        if session_id:
            deployment_runtime_overrides(session_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    run = {"kind": "benchmark", "id": str(uuid4()), "status": "queued", "created_at": _now(), **request.model_dump(), "cluster_session_id": session_id}
    _save(run)
    _tasks[run["id"]] = asyncio.create_task(_execute(run["id"]))
    return run


@router.post("/workflow-runs", status_code=202)
async def create_workflow_run(request: EvaluateWorkflowRequest) -> dict:
    try:
        deployment_runtime_overrides(request.cluster_session_id)
        content = {
            "model": {"name": request.model},
            "decode": {"replicaCount": request.replicas, "tensorParallelSize": request.tensor_parallel_size},
            "runtime": {**({"image": request.image} if request.image else {})},
        }
        configuration = DeployableConfiguration(
            type="optimized-baseline", provider_ref="optimized-baseline", format="helm", content=content,
            checksum=configuration_checksum(content),
        )
        deployment = await deployment_run_manager.start_run(DeploymentRunCreateRequest(
            configurations=[configuration],
            provenance={"cluster_session_id": request.cluster_session_id, "evaluate_workflow": True},
        ))
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    workflow = {
        "kind": "workflow", "id": str(uuid4()), "status": "deploying", "created_at": _now(), "deployment_run_id": deployment.id,
        "model": request.model, "harness": request.harness, "workload": request.workload, "parallelism": request.parallelism,
    }
    _save(workflow)
    _workflow_tasks[workflow["id"]] = asyncio.create_task(_execute_workflow(workflow["id"]))
    return workflow


@router.post("/sources/resolve")
async def resolve_evaluation_source(source: SourceSpec) -> dict:
    try:
        root = await asyncio.to_thread(resolve_source, source)
        guides = discover_guides(root)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    return {"root": str(root), "source": source.model_dump(mode="json"), "guides": guides}


@router.post("/evaluations", status_code=202)
async def create_evaluation(request: EvaluationCreateRequest) -> dict:
    try:
        deployment_runtime_overrides(request.cluster_session_id)
        root = await asyncio.to_thread(resolve_source, request.source)
        available_guides = {item["id"]: item for item in discover_guides(root)}
        unsupported = [workload.guide for workload in request.workloads if not available_guides.get(workload.guide, {}).get("supported")]
        if unsupported:
            raise ValueError(f"unsupported deployment guides: {', '.join(sorted(set(unsupported)))}")
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    workflow = {
        "kind": "workflow",
        "id": str(uuid4()),
        "name": request.name,
        "status": "queued",
        "created_at": _now(),
        "cluster_session_id": request.cluster_session_id,
        "source": {**request.source.model_dump(mode="json"), "resolved_root": str(root)},
        "runtime": request.runtime.model_dump(mode="json"),
        "workloads": [workload.model_dump(mode="json") for workload in request.workloads],
        "cases": _evaluation_cases(request),
        "report": None,
    }
    try:
        _save(workflow)
        _workflow_tasks[workflow["id"]] = asyncio.create_task(_execute_evaluation(workflow["id"]))
    except (OSError, RuntimeError, TypeError, ValueError) as error:
        raise HTTPException(status_code=503, detail=f"evaluation could not be queued: {error}") from error
    return workflow


@router.post("/workflow-runs/{workflow_id}/retry", status_code=202)
async def retry_workflow_run(workflow_id: str) -> dict:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    if workflow.get("status") not in {"failed", "cancelled"} or "cases" not in workflow:
        raise HTTPException(status_code=409, detail="only failed or cancelled multi-workload evaluations can be retried")
    for case in workflow["cases"]:
        if case["status"] == "succeeded":
            continue
        deployment, ready_case = _ready_deployment_case(workflow_id, case)
        if ready_case is not None:
            case.update(
                status="benchmarking",
                error=None,
                evaluation_run_id=None,
                deployment_run_id=deployment.id,
                deployment_case_id=ready_case.id,
                execution_id=ready_case.execution_id,
            )
        else:
            case.update(status="queued", error=None, deployment_run_id=None, evaluation_run_id=None, deployment_case_id=None, execution_id=None)
    workflow.update(status="queued", error=None, report=None, finished_at=None)
    _save(workflow)
    _workflow_tasks[workflow_id] = asyncio.create_task(_execute_evaluation(workflow_id))
    return workflow


@router.post("/workflow-runs/{workflow_id}/cancel")
async def cancel_workflow_run(workflow_id: str) -> dict:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    task = _workflow_tasks.get(workflow_id)
    if task is None or task.done():
        raise HTTPException(status_code=409, detail="evaluate workflow is not active")
    workflow["status"] = "cancelling"
    _save(workflow)
    active = next((case for case in workflow.get("cases", []) if case["id"] == workflow.get("active_case_id")), None)
    if active and active.get("evaluation_run_id") in _tasks:
        _tasks[active["evaluation_run_id"]].cancel()
    if active and active.get("deployment_run_id"):
        deployment_run_manager.worker_for_run(active["deployment_run_id"]).request_cancel(active["deployment_run_id"])
    task.cancel()
    return {"id": workflow_id, "status": "cancelling"}


@router.delete("/workflow-runs/{workflow_id}", status_code=204)
async def delete_workflow_run(workflow_id: str) -> None:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    if workflow.get("status") not in {"succeeded", "failed", "cancelled"}:
        raise HTTPException(status_code=409, detail="active evaluation must be cancelled before deletion")
    for case in workflow.get("cases", []):
        evaluation_id = case.get("evaluation_run_id")
        if evaluation_id:
            _path("benchmark", evaluation_id).unlink(missing_ok=True)
    _path("workflow", workflow_id).unlink(missing_ok=True)


@router.on_event("startup")
async def reconcile_evaluate_runs() -> None:
    """Reconcile persisted work whose in-memory task was lost on restart."""
    active_statuses = {"queued", "running", "cancelling", "deploying", "benchmarking"}
    benchmark_records = _records("benchmark")
    for record in benchmark_records:
        if record.get("status") not in active_statuses:
            continue
        record.update(
            status="failed",
            error="evaluation process was interrupted by a service restart",
            finished_at=_now(),
        )
        _save(record)
    for workflow in _records("workflow"):
        if "cases" in workflow:
            if workflow.get("status") in {"queued", "running", "deploying", "benchmarking"}:
                _workflow_tasks[workflow["id"]] = asyncio.create_task(_execute_evaluation(workflow["id"]))
            continue
        if workflow.get("status") not in {"deploying", "benchmarking"}:
            continue
        deployment = _store.get_run(workflow["deployment_run_id"])
        if deployment is None:
            workflow.update(status="failed", error="deployment run was unavailable after service restart", finished_at=_now())
            _save(workflow)
            continue
        if deployment.status.value == "queued":
            deployment_run_manager.resume_run(deployment.id)
        elif deployment.status.value == "running" and not any(case.execution_id for case in deployment.cases):
            workflow.update(
                status="failed",
                error="deployment was interrupted before creating an execution",
                finished_at=_now(),
            )
            _save(workflow)
            continue
        _workflow_tasks[workflow["id"]] = asyncio.create_task(_execute_workflow(workflow["id"]))


@router.get("/deployments")
async def list_ready_deployments() -> dict:
    """Ready deployment executions that a benchmark-only run can target."""
    items = []
    for run in _store.list_runs():
        for case in run.cases:
            if not case.execution_id:
                continue
            execution = _store.get_execution(case.execution_id)
            if execution is None or execution.status != DeploymentStatus.READY or execution.endpoint is None:
                continue
            created_at = getattr(run, "created_at", None)
            items.append({
                "deployment_execution_id": case.execution_id,
                "deployment_run_id": run.id,
                "model": _execution_model(execution),
                "namespace": execution.namespace,
                "endpoint": execution.endpoint.url,
                "guide": case.provider_ref,
                "cluster_session_id": execution.provenance.get("cluster_session_id"),
                "created_at": created_at.isoformat() if hasattr(created_at, "isoformat") else created_at,
            })
    items.sort(key=lambda item: str(item.get("created_at") or ""), reverse=True)
    return {"items": items}


@router.get("/runs")
async def list_runs() -> dict:
    return {"items": sorted(_records("benchmark"), key=lambda run: run["created_at"], reverse=True)}


@router.get("/runs/{run_id}")
async def get_run(run_id: str) -> dict:
    try:
        run = _get("benchmark", run_id)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if run is None:
        raise HTTPException(status_code=404, detail="evaluate run not found")
    return run


@router.get("/workflow-runs")
async def list_workflow_runs() -> dict:
    return {"items": sorted(_records("workflow"), key=lambda run: run["created_at"], reverse=True)}


@router.get("/workflow-runs/{workflow_id}")
async def get_workflow_run(workflow_id: str) -> dict:
    try:
        workflow = _get("workflow", workflow_id)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    return workflow


@router.get("/workflow-runs/{workflow_id}/details")
async def get_workflow_run_details(workflow_id: str) -> dict:
    try:
        workflow = _get("workflow", workflow_id)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    if "cases" in workflow:
        if _restore_deployment_links(workflow):
            _save(workflow)
        for evaluation_case in workflow["cases"]:
            if evaluation_case.get("error") != "The linked deployment record was deleted":
                continue
            for dependent_case in workflow["cases"]:
                if dependent_case is evaluation_case or dependent_case.get("status") not in {"queued", "deploying"}:
                    continue
                dependent_case.update(
                    status="cancelled",
                    error="Not started because a required deployment record was deleted",
                )
                _save(workflow)
        case_details = []
        for evaluation_case in workflow["cases"]:
            deployment = _store.get_run(evaluation_case["deployment_run_id"]) if evaluation_case.get("deployment_run_id") else None
            if evaluation_case.get("deployment_run_id") and deployment is None:
                evaluation_case.update(
                    status="failed",
                    deployment_run_id=None,
                    deployment_case_id=None,
                    execution_id=None,
                    error="The linked deployment record was deleted",
                )
                for dependent_case in workflow["cases"]:
                    if dependent_case is evaluation_case or dependent_case.get("status") not in {"queued", "deploying"}:
                        continue
                    dependent_case.update(
                        status="cancelled",
                        error="Not started because a required deployment record was deleted",
                    )
                _save(workflow)
            deployment_cases = []
            if deployment:
                for case in deployment.cases:
                    execution = _store.get_execution(case.execution_id) if case.execution_id else None
                    deployment_cases.append({
                        "id": case.id, "status": case.status, "guide": case.provider_ref, "attempt": case.attempt,
                        "failure": case.failure, "execution_id": case.execution_id,
                        "namespace": execution.namespace if execution else None,
                        "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
                        "execution_status": execution.status if execution else None,
                        "diagnostics": execution.diagnostics if execution else None,
                    })
            benchmark = _get("benchmark", evaluation_case["evaluation_run_id"]) if evaluation_case.get("evaluation_run_id") else None
            case_details.append({"case": evaluation_case, "deployment": deployment, "deployment_cases": deployment_cases, "evaluation": benchmark})
        return {"workflow": workflow, "cases": case_details, "report": workflow.get("report")}
    deployment = _store.get_run(workflow["deployment_run_id"])
    deployment_cases = []
    if deployment is not None:
        for case in deployment.cases:
            execution = _store.get_execution(case.execution_id) if case.execution_id else None
            deployment_cases.append({
                "id": case.id,
                "status": case.status,
                "guide": case.provider_ref,
                "attempt": case.attempt,
                "failure": case.failure,
                "execution_id": case.execution_id,
                "namespace": execution.namespace if execution else None,
                "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
                "execution_status": execution.status if execution else None,
                "diagnostics": execution.diagnostics if execution else None,
            })
    evaluation = _get("benchmark", workflow["evaluation_run_id"]) if workflow.get("evaluation_run_id") else None
    return {
        "workflow": workflow,
        "deployment": {
            "id": deployment.id,
            "status": deployment.status,
            "created_at": deployment.created_at,
            "started_at": deployment.started_at,
            "finished_at": deployment.finished_at,
            "cases": deployment_cases,
        } if deployment else None,
        "evaluation": evaluation,
    }


@router.post("/runs/{run_id}/cancel")
async def cancel_run(run_id: str) -> dict:
    task = _tasks.get(run_id)
    try:
        run = _get("benchmark", run_id)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if run is None:
        raise HTTPException(status_code=404, detail="evaluate run not found")
    if task is None or task.done():
        raise HTTPException(status_code=409, detail="evaluate run is not active")
    run["status"] = "cancelling"
    _save(run)
    task.cancel()
    return {"id": run_id, "status": "cancelling"}