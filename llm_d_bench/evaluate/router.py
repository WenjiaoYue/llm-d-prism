"""Evaluate ready deployments with the local llm-d-benchmark CLI."""

from __future__ import annotations

import asyncio
import fcntl
import json
import os
import re
import signal
import shutil
import subprocess
import sys
import tempfile
import math
import yaml
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, model_validator

from llm_d_bench.cluster import deployment_runtime_overrides, require_active_session, sessions
from llm_d_bench.cluster import registry as cluster_registry
from llm_d_bench.configuration.service import get_configuration_artifact
from llm_d_bench.deploy.application import cluster_deployment_source, deployment_run_manager
from llm_d_bench.deploy.contracts import DeployableConfiguration, DeploymentRunCreateRequest, DeploymentStatus, RuntimeBinding
from llm_d_bench.deploy.capabilities import provider_supports
from llm_d_bench.deploy.usage import register_usage_probe
from llm_d_bench.evaluate.models import (
    BenchmarkSource,
    ConcurrencyStage,
    EvaluationCreateRequest,
    RateStage,
    SharedPrefixWorkloadSpec,
    WorkloadMatrixPoint,
    validate_inline_workload,
)
from llm_d_bench.monitoring.deployment import service as deployment_monitoring
from llm_d_bench.monitoring.profiling.service import (
    collect_benchmark_observability,
    wait_for_deployment_metrics,
)
from llm_d_bench.utils.artifacts import configuration_checksum

router = APIRouter(prefix="/api/v1/evaluate", tags=["evaluate"])
_store = deployment_run_manager.store
_application_root = Path(__file__).resolve().parents[2]
_results_root = Path(
    os.environ.get(
        "LLM_D_BENCH_EVALUATE_RESULTS_DIR",
        str(Path.home() / ".cache" / "llm-d-bench" / "prism-evaluate-results"),
    )
).resolve()
_runs_directory = Path(
    os.environ.get(
        "LLM_D_BENCH_EVALUATE_STORE",
        str(Path.home() / ".llm_d_bench" / "run_store" / "evaluate"),
    )
).resolve()
_benchmark_directory = _runs_directory / "runs"
_workflow_directory = _runs_directory / "workflows"
_benchmark_directory.mkdir(parents=True, exist_ok=True)
_workflow_directory.mkdir(parents=True, exist_ok=True)
_tasks: dict[str, asyncio.Task[None]] = {}
_workflow_tasks: dict[str, asyncio.Task[None]] = {}
_benchmark_install_lock = asyncio.Lock()
_BENCHMARK_REPOSITORY = os.environ.get(
    "LLM_D_BENCHMARK_REPOSITORY", "https://github.com/llm-d/llm-d-benchmark.git"
)
_BENCHMARK_REVISION = os.environ.get(
    "LLM_D_BENCHMARK_REVISION", "87d03da11e057e7eb5acf97f2cc01d79a35c7858"
)
_BENCHMARK_PLANNER = "git+https://github.com/llm-d-incubation/llm-d-planner.git@v0.1.0"
_BENCHMARK_VERSION_OVERRIDES = (
    "chartVersions.llmDInfra=v1.4.0",
    "chartVersions.llmDModelservice=v0.4.9",
    "wva.image.tag=0.5.1",
)
# Default concurrency sweep for a matrix point when the caller doesn't supply its own
# concurrency_stages: closed-loop (inference-perf `type: concurrent`) stages, each run
# in the same llmdbenchmark invocation and read back individually via its own
# stage_<index>_lifecycle_metrics.json.
_DEFAULT_CONCURRENCY_STAGES = (
    ConcurrencyStage(concurrency=1, num_requests=32),
    ConcurrencyStage(concurrency=8, num_requests=96),
    ConcurrencyStage(concurrency=32, num_requests=96),
    ConcurrencyStage(concurrency=64, num_requests=192),
)


def _cluster_benchmark_runtime(session_id: str) -> dict[str, str]:
    """Resolve llm-d-benchmark only from the connected cluster record."""
    session = require_active_session(session_id)
    cluster = cluster_registry.require_cluster(session.server_id)
    if not cluster.llm_d_benchmark_repo_path:
        raise ValueError(
            f'Cluster "{cluster.name or cluster.id}" has no downloaded llm-d-benchmark source. '
            "Configure and download its Software Versions before benchmarking."
        )
    checkout = Path(cluster.llm_d_benchmark_repo_path).expanduser().resolve()
    if not checkout.is_dir():
        raise ValueError(
            f'Cluster "{cluster.name or cluster.id}" llm-d-benchmark source path is unavailable: {checkout}. '
            "Download its Software Versions again before benchmarking."
        )
    return {
        "resolved_repository": str(checkout),
        "ref": cluster.llm_d_benchmark_ref or "",
        "resolved_from": "cluster-registry",
    }


def _validate_evaluation_capacity(configuration: DeployableConfiguration) -> None:
    """Reject clearly impossible XPU topologies before any cluster mutation."""
    content = configuration.content
    runtime = content.get("runtime") or {}
    source = (content.get("officialGuide") or {}).get("source") or {}
    if source.get("accelerator") != "xpu" and "xpu" not in str(runtime.get("image") or "").lower():
        return
    match = re.search(r"(?:^|[-_/])(\d+(?:\.\d+)?)b(?:[-_/]|$)", str((content.get("model") or {}).get("name") or ""), re.IGNORECASE)
    memory_gib = float(os.environ.get("PRISM_ACCELERATOR_MEMORY_GIB", "0") or 0)
    if match and memory_gib > 0:
        footprint_gib = float(match.group(1)) * 2 * 1.2 * 1e9 / 1024**3
        recommended_tp = max(1, math.ceil(footprint_gib / (memory_gib * 0.9)))
        components = [
            (name, content.get(name))
            for name in ("serving", "prefill", "decode")
            if isinstance(content.get(name), dict)
        ]
        for name, component in components:
            tp = component.get("tensorParallelSize")
            if isinstance(tp, int) and tp < recommended_tp:
                raise ValueError(
                    f"{name} TP={tp} is too small for the estimated {footprint_gib:.1f} GiB model footprint "
                    f"on {memory_gib:g} GiB XPU cards; use TP>={recommended_tp} or a smaller/quantized model"
                )
    allowed_devices = [item for item in os.environ.get("PRISM_GPU_PCI_ALLOWLIST", "").split(",") if item.strip()]
    if allowed_devices:
        components = [
            component for name, component in (("prefill", content.get("prefill")), ("decode", content.get("decode") or content.get("serving")))
            if isinstance(component, dict) and (name == "decode" or configuration.provider_ref == "pd-disaggregation")
        ]
        required = sum(
            int(component.get("replicaCount") or 0) * int(component.get("tensorParallelSize") or 0)
            for component in components
        )
        if required > len(allowed_devices):
            raise ValueError(
                f"configuration requires {required} XPU cards, but only {len(allowed_devices)} are available to Prism"
            )


@router.get("/benchmark-defaults")
async def benchmark_defaults() -> dict[str, object]:
    configured_executable = os.environ.get("LLM_D_BENCHMARK_EXECUTABLE", "").strip()
    configured_root = os.environ.get("LLM_D_BENCHMARK_ROOT", "").strip()
    return {
        "mode": "local-runtime" if configured_executable or shutil.which("llmdbenchmark") else "managed-source",
        "repository": _BENCHMARK_REPOSITORY,
        "revision": _BENCHMARK_REVISION,
        "localRuntimeConfigured": bool(configured_executable or configured_root or shutil.which("llmdbenchmark")),
    }


class EvaluateRunRequest(BaseModel):
    deployment_execution_id: str = Field(min_length=1)
    cluster_session_id: str | None = Field(default=None, min_length=36, max_length=36)
    specification_file: str = Field(default="guides/optimized-baseline", min_length=1, max_length=500)
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    workload_yaml: str | None = Field(default=None, max_length=262_144)
    parallelism: int = Field(default=1, ge=1, le=32)
    wait_timeout_seconds: int = Field(default=7200, ge=1, le=14400)
    accelerator_profile: str | None = Field(
        default=None, max_length=253, pattern=r"^[a-z0-9]([-.a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-.a-z0-9]*[a-z0-9])?)+$"
    )
    storage_class_name: str | None = Field(
        default=None, max_length=253, pattern=r"^[a-z0-9]([-.a-z0-9]*[a-z0-9])?$"
    )
    http_proxy: str = Field(default="", max_length=1000)
    https_proxy: str = Field(default="", max_length=1000)
    no_proxy: str = Field(default="", max_length=2000)
    benchmark_source: BenchmarkSource | None = None
    matrix: list[WorkloadMatrixPoint] = Field(default_factory=list, max_length=50)
    concurrency_stages: list[ConcurrencyStage] = Field(default_factory=list, max_length=20)
    warmup_requests: int = Field(default=2, ge=0, le=50)
    shared_prefix: SharedPrefixWorkloadSpec | None = None
    use_baseline_endpoint: bool = Field(
        default=False,
        description=(
            "Target the deployment execution's `baseline_url` (a plain Kubernetes Service that "
            "bypasses the Guide's routing layer, e.g. round-robin across the same pods) instead "
            "of its normal routed `url`. Requires the Guide provider to expose a baseline "
            "endpoint; fails clearly otherwise."
        ),
    )

    @model_validator(mode="after")
    def exclusive_workload_generators(self) -> EvaluateRunRequest:
        generators = int(bool(self.matrix)) + int(self.shared_prefix is not None) + int(bool(self.workload_yaml))
        if generators > 1:
            raise ValueError("matrix, shared_prefix, and workload_yaml are mutually exclusive workload generators")
        if self.workload_yaml:
            validate_inline_workload(self.workload_yaml)
        return self


class EvaluateWorkflowRequest(BaseModel):
    model: str = Field(min_length=1, max_length=300)
    cluster_session_id: str = Field(min_length=36, max_length=36)
    replicas: int = Field(default=1, ge=1, le=32)
    tensor_parallel_size: int = Field(default=1, ge=1, le=16)
    image: str = Field(default="", max_length=500)
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    parallelism: int = Field(default=1, ge=1, le=32)


def _baseline_key(configuration: DeployableConfiguration, benchmark: dict) -> str:
    content = configuration.content
    payload = {
        "model": content.get("model"),
        "decode": content.get("decode") or content.get("serving"),
        "runtime": content.get("runtime"),
        "custom_parameters": content.get("customParameters"),
        "benchmark": benchmark,
    }
    return configuration_checksum(payload)


def _baseline_configuration(
    source: DeployableConfiguration,
    baseline_type: str,
    workload_ids: list[str],
    source_artifact_id: str,
    parameters: dict | None = None,
) -> DeployableConfiguration:
    """Build an explicit XPU/vLLM comparison deployment from a candidate."""
    source_content = source.content
    baseline_content = {
        "model": source_content.get("model"),
        "decode": source_content.get("decode") or source_content.get("serving"),
        **({"runtime": source_content["runtime"]} if isinstance(source_content.get("runtime"), dict) else {}),
        **({"customParameters": source_content["customParameters"]} if isinstance(source_content.get("customParameters"), list) else {}),
        **({"modelSecret": source_content["officialGuide"]["modelSecret"]}
           if isinstance(source_content.get("officialGuide"), dict)
           and isinstance(source_content["officialGuide"].get("modelSecret"), dict) else {}),
    }
    provider_ref = "baseline-vllm"
    if baseline_type in {"router-neutral", "router-round-robin", "load-only", "affinity-only", "optimized-baseline"}:
        provider_ref = "optimized-baseline"
        baseline_content["routerProfile"] = (
            "router-neutral" if baseline_type in {"router-neutral", "router-round-robin"} else baseline_type
        )
    parameters = parameters or {}
    decode = dict(baseline_content.get("decode") or {})
    field_map = {
        "replicas": "replicaCount",
        "tensor_parallel_size": "tensorParallelSize",
        "max_model_len": "maxModelLen",
        "max_num_seqs": "maxNumSeqs",
    }
    for source_name, target_name in field_map.items():
        if parameters.get(source_name) is not None:
            decode[target_name] = parameters[source_name]
    baseline_content["decode"] = decode
    argument_map = {
        "gpu_memory_utilization": "gpu-memory-utilization",
        "block_size": "block-size",
        "max_num_batched_tokens": "max-num-batched-tokens",
    }
    custom = [
        item for item in baseline_content.get("customParameters", [])
        if item.get("name") not in argument_map.values()
    ]
    custom.extend(
        {"target": "decode", "kind": "argument", "name": argument_name, "value": str(parameters[field_name])}
        for field_name, argument_name in argument_map.items()
        if parameters.get(field_name) is not None
    )
    if custom:
        baseline_content["customParameters"] = custom
    return DeployableConfiguration(
        type="baseline",
        provider_ref=provider_ref,
        format="helm",
        content=baseline_content,
        checksum=configuration_checksum(baseline_content),
        provenance={
            "system_generated": True,
            "baseline_type": baseline_type,
            "derived_from_benchmark_plans": workload_ids,
            "derived_from_configuration_artifact_id": source_artifact_id,
        },
    )


def _evaluation_cases(request: EvaluationCreateRequest, artifacts: dict) -> list[dict]:
    cases: list[dict] = []
    baseline_ids: dict[str, str] = {}
    for ordinal, plan in enumerate(request.benchmark_plans):
        artifact = artifacts[plan.configuration_artifact_id]
        if "kubernetes-service" in plan.baseline_types and not provider_supports(
            artifact.deployable_configuration.provider_ref, "supports_kubernetes_service_baseline"
        ):
            raise ValueError(
                f"kubernetes-service baseline is not supported for {artifact.deployable_configuration.provider_ref} configurations"
            )
        scenarios = plan.scenarios or [None]
        for scenario_ordinal, scenario in enumerate(scenarios):
            benchmark = (scenario.benchmark if scenario else plan.benchmark).model_dump(mode="json")
            workload_id = f"{plan.id}--{scenario.id}" if scenario else plan.id
            guide_case_id = (
                f"guide-{ordinal + 1}-{scenario_ordinal + 1}" if scenario else f"guide-{ordinal + 1}"
            )
            scenario_metadata = {
                "scenario_id": scenario.id if scenario else None,
                "scenario_name": scenario.name if scenario else None,
                "scenario_description": scenario.description if scenario else "",
                "sla_targets": scenario.sla_targets.model_dump(mode="json", exclude_none=True) if scenario else {},
            }
            plan_baseline_ids = []
            for baseline_type in plan.baseline_types:
                parameter_model = plan.baseline_parameters.get(baseline_type)
                baseline_parameters = parameter_model.model_dump(mode="json", exclude_none=True) if parameter_model else {}
                baseline_benchmark = {**benchmark, "baseline_type": baseline_type, "baseline_parameters": baseline_parameters}
                key = (
                    f"kubernetes-service:{guide_case_id}"
                    if baseline_type == "kubernetes-service"
                    else _baseline_key(artifact.deployable_configuration, baseline_benchmark)
                )
                baseline_id = baseline_ids.get(key)
                if baseline_id is None:
                    baseline_id = f"baseline-{len(baseline_ids) + 1}"
                    baseline_ids[key] = baseline_id
                    cases.append({
                        "id": baseline_id, "kind": "baseline", "status": "queued", "workload_ids": [workload_id],
                        "benchmark": baseline_benchmark, "deployment_run_id": None, "evaluation_run_id": None,
                        "configuration_artifact_id": None, "benchmark_plan_id": plan.id,
                        "deployment_group_id": f"{plan.id}:baseline:{baseline_type}",
                        "baseline_type": baseline_type,
                        "baseline_parameters": baseline_parameters,
                        "dependent_guide_case_id": guide_case_id if baseline_type == "kubernetes-service" else None,
                        "preserve_deployment": False,
                        **scenario_metadata,
                    })
                else:
                    baseline_case = next(item for item in cases if item["id"] == baseline_id)
                    baseline_case["workload_ids"].append(workload_id)
                plan_baseline_ids.append(baseline_id)
            cases.append({
                "id": guide_case_id, "kind": "guide", "status": "queued", "workload_ids": [workload_id],
                "baseline_case_id": plan_baseline_ids[0] if plan_baseline_ids else None,
                "baseline_case_ids": plan_baseline_ids, "benchmark": benchmark,
                "deployment_run_id": None, "evaluation_run_id": None,
                "configuration_artifact_id": plan.configuration_artifact_id,
                "benchmark_plan_id": plan.id,
                "deployment_group_id": f"{plan.id}:guide",
                "preserve_deployment": plan.preserve_deployment,
                "deployment_configuration": artifact.deployable_configuration.model_dump(mode="json"),
                **scenario_metadata,
            })
    # Candidate correctness is the primary objective. Run user-selected Guide
    # configurations before optional comparison references so an experimental
    # control cannot prevent the actual Guide from being deployed and measured.
    return sorted(cases, key=lambda case: 0 if case["kind"] == "guide" else 1)


def _ordered_evaluation_cases(cases: list[dict]) -> list[dict]:
    """Run each Guide immediately before its same-pod Kubernetes Service baseline.

    Independently deployed baselines remain after all candidate Guides, preserving the original
    candidate-first failure policy while guaranteeing that a same-pod baseline sees the exact
    execution and cache state produced by its owning candidate.
    """
    ordered: list[dict] = []
    consumed: set[str] = set()
    for guide in (item for item in cases if item["kind"] == "guide"):
        ordered.append(guide)
        consumed.add(guide["id"])
        for baseline in cases:
            if (
                baseline.get("baseline_type") == "kubernetes-service"
                and baseline.get("dependent_guide_case_id") == guide["id"]
            ):
                ordered.append(baseline)
                consumed.add(baseline["id"])
    ordered.extend(item for item in cases if item["id"] not in consumed)
    return ordered


def _embedded_configuration(case: dict) -> DeployableConfiguration | None:
    embedded = case.get("deployment_configuration")
    if not isinstance(embedded, dict):
        return None
    configuration = DeployableConfiguration.model_validate(embedded)
    if configuration.checksum != configuration_checksum(configuration.content):
        raise ValueError(f"stored configuration snapshot for case {case['id']} failed checksum validation")
    return configuration


def _case_configuration(workflow: dict, case: dict) -> DeployableConfiguration:
    embedded = _embedded_configuration(case)
    if embedded is not None:
        return embedded
    artifact_id = case.get("configuration_artifact_id")
    legacy_artifact_id = workflow.get("configuration_artifact_id") if not artifact_id else None
    artifact_id = artifact_id or legacy_artifact_id
    if artifact_id:
        artifact = get_configuration_artifact(artifact_id)
        if artifact is None:
            raise ValueError(
                f"configuration snapshot for case {case['id']} was not retained and artifact {artifact_id} "
                "is no longer available; retry cannot reproduce the original configuration"
            )
        configuration = artifact.deployable_configuration
        content = configuration.content
        runtime_source = "configuration"
        if legacy_artifact_id and not content.get("runtime"):
            spec = case.get("spec", {})
            runtime = workflow.get("runtime", {})
            image = runtime.get("build_image_name") if runtime.get("image_mode") == "build-from-source" else runtime.get("image")
            content = {
                **content,
                "runtime": {
                    "image": image,
                    "imageMode": runtime.get("image_mode"),
                    "buildSourceUrl": runtime.get("build_source_url", ""),
                    "mountPath": spec.get("mount_path", ""),
                },
            }
            runtime_source = "legacy-evaluation-overlay"
        return configuration.model_copy(update={
            "content": content,
            "checksum": configuration_checksum(content),
            "provenance": {
                **configuration.provenance,
                "configuration_artifact_id": artifact.artifact_id,
                "evaluation_id": workflow["id"],
                "evaluation_case_id": case["id"],
                "runtime_source": runtime_source,
            },
        })
    # Compatibility path for workflow records created before artifact-first evaluations.
    spec = case["spec"]
    runtime = workflow["runtime"]
    image = runtime["build_image_name"] if runtime["image_mode"] == "build-from-source" else runtime["image"]
    legacy_deployment_runtime = {
        "image": image,
        "imageMode": runtime["image_mode"],
        "buildSourceUrl": runtime["build_source_url"],
        "mountPath": spec["mount_path"],
    }
    provider = "baseline-vllm" if case["kind"] == "baseline" else spec["guide"]
    decode = {
        "replicaCount": spec.get("decode_replicas") or spec.get("replicas"),
        "tensorParallelSize": spec.get("decode_tensor_parallel_size") or spec.get("tensor_parallel_size"),
    }
    content = {
        "model": {"name": spec["model"]},
        "decode": decode,
        "runtime": legacy_deployment_runtime,
        "customParameters": spec.get("custom_parameters", []),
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


def _should_cleanup_deployment(*, owns_deployment: bool, benchmark_succeeded: bool, case: dict) -> bool:
    return owns_deployment and (
        not benchmark_succeeded or not bool(case.get("preserve_deployment", False))
    )


def _share_suite_deployment(workflow: dict, case: dict, deployment_run_id: str) -> None:
    """Link later scenarios in the same suite arm to one reusable deployment."""
    group_id = case.get("deployment_group_id")
    if not group_id:
        return
    for sibling in workflow.get("cases", []):
        if sibling.get("deployment_group_id") == group_id and sibling.get("status") == "queued":
            sibling["deployment_run_id"] = deployment_run_id


def _has_pending_suite_scenario(workflow: dict, case: dict) -> bool:
    group_id = case.get("deployment_group_id")
    return bool(group_id) and any(
        sibling["id"] != case["id"]
        and sibling.get("deployment_group_id") == group_id
        and sibling.get("status") not in {"succeeded", "failed", "cancelled"}
        for sibling in workflow.get("cases", [])
    )


def _runtime_binding(workflow: dict) -> RuntimeBinding:
    runtime = workflow["runtime"]
    return RuntimeBinding(
        cluster_session_id=workflow["cluster_session_id"],
        environment={
            key: value
            for key, value in {
                "HTTP_PROXY": runtime.get("http_proxy", ""),
                "HTTPS_PROXY": runtime.get("https_proxy", ""),
                "NO_PROXY": runtime.get("no_proxy", ""),
            }.items()
            if value
        },
    )


def _rebind_retry_session(workflow: dict) -> None:
    """Bind Retry runtime to the current session for the original target cluster."""
    session_id = workflow.get("cluster_session_id")
    if not session_id:
        return
    try:
        deployment_runtime_overrides(session_id)
        return
    except ValueError as error:
        if str(error) != "cluster session is no longer active":
            raise
    cluster_ids = set()
    for case in workflow.get("cases", []):
        configuration = _case_configuration(workflow, case)
        cluster_ref = configuration.provenance.get("cluster_ref")
        if isinstance(cluster_ref, dict) and cluster_ref.get("id"):
            cluster_ids.add(str(cluster_ref["id"]))
            continue
        official = configuration.content.get("officialGuide")
        cluster = official.get("cluster") if isinstance(official, dict) else None
        if isinstance(cluster, dict) and cluster.get("id"):
            cluster_ids.add(str(cluster["id"]))
    if len(cluster_ids) != 1:
        raise ValueError(
            "the original target cluster cannot be determined from this evaluation; "
            "create a new evaluation on the ready cluster"
        )
    cluster_id = next(iter(cluster_ids))
    session = sessions.get_session_for_server(cluster_id)
    if session is None:
        raise ValueError(
            f"cluster {cluster_id} has no active session; reconnect that cluster before retrying"
        )
    deployment_runtime_overrides(session.id)
    workflow["cluster_session_id"] = session.id


def _benchmark_specification(case: dict) -> str:
    configured = os.environ.get("LLM_D_BENCH_SPECIFICATION_FILE")
    if configured:
        return configured
    if case["kind"] == "baseline":
        return "guides/optimized-baseline"
    embedded = _embedded_configuration(case)
    if embedded is not None:
        return f"guides/{embedded.provider_ref}"
    artifact = get_configuration_artifact(case.get("configuration_artifact_id", ""))
    if artifact is not None:
        return f"guides/{artifact.deployable_configuration.provider_ref}"
    return f"guides/{case['spec']['guide']}"


def _configuration_facts(case: dict) -> dict:
    configuration = _embedded_configuration(case)
    artifact_id = case.get("configuration_artifact_id")
    if configuration is None:
        artifact = get_configuration_artifact(artifact_id or "")
        configuration = artifact.deployable_configuration if artifact is not None else None
        artifact_id = artifact.artifact_id if artifact is not None else artifact_id
    if configuration is None:
        return case.get("spec", {})
    content = configuration.content
    decode = content.get("decode") or content.get("serving") or {}
    prefill = content.get("prefill") or {}
    runtime = content.get("runtime") or {}
    guide_source = configuration.provenance.get("guide_source") or {}
    return {
        "configuration_artifact_id": artifact_id,
        "model": (content.get("model") or {}).get("name"),
        "guide": configuration.provider_ref,
        "guide_variant": content.get("guideVariant"),
        "runtime": runtime.get("modelServer") or guide_source.get("modelServer") or guide_source.get("model_server"),
        "accelerator": guide_source.get("accelerator"),
        "image": runtime.get("image"),
        "replicas": decode.get("replicaCount"),
        "tensor_parallel_size": decode.get("tensorParallelSize"),
        "decode_replicas": decode.get("replicaCount"),
        "decode_tensor_parallel_size": decode.get("tensorParallelSize"),
        "prefill_replicas": prefill.get("replicaCount"),
        "prefill_tensor_parallel_size": prefill.get("tensorParallelSize"),
        "benchmark": case.get("benchmark") or case.get("spec", {}).get("benchmark", {}),
    }


def _accelerator_count(configuration: dict) -> int | None:
    if configuration.get("prefill_replicas") is not None:
        values = (
            configuration.get("prefill_replicas"), configuration.get("prefill_tensor_parallel_size"),
            configuration.get("decode_replicas"), configuration.get("decode_tensor_parallel_size"),
        )
        if all(isinstance(value, int) for value in values):
            return values[0] * values[1] + values[2] * values[3]
        return None
    replicas = configuration.get("replicas")
    tp = configuration.get("tensor_parallel_size")
    return replicas * tp if isinstance(replicas, int) and isinstance(tp, int) else None


def _comparison_parity(guide: dict, baseline: dict) -> dict:
    checks = {
        "model": bool(guide.get("model") and guide.get("model") == baseline.get("model")),
        "runtime": bool(guide.get("runtime") and guide.get("runtime") == baseline.get("runtime")),
        "accelerator_type": bool(guide.get("accelerator") and guide.get("accelerator") == baseline.get("accelerator")),
        "accelerator_count": _accelerator_count(guide) is not None and _accelerator_count(guide) == _accelerator_count(baseline),
        "workload": bool(guide.get("benchmark") and guide.get("benchmark") == baseline.get("benchmark")),
    }
    return {"valid": all(checks.values()), "checks": checks, "guide_accelerators": _accelerator_count(guide), "baseline_accelerators": _accelerator_count(baseline)}


def _sla_evaluation(metrics: dict, targets: dict) -> dict:
    """Evaluate optional scenario targets without changing benchmark execution status."""
    checks: dict[str, dict] = {}
    distributions = metrics.get("latency_distributions") or {}
    for metric, distribution in (("ttft", "ttft"), ("tpot", "tpot")):
        threshold = targets.get(f"{metric}_ms")
        if threshold is None:
            continue
        percentile = targets.get(f"{metric}_percentile", "p99")
        actual = (distributions.get(distribution) or {}).get(f"{percentile}_ms")
        checks[metric] = {
            "actual": actual, "target": threshold, "unit": "ms", "percentile": percentile,
            "met": actual <= threshold if isinstance(actual, (int, float)) else None,
        }
    for name, metric_key, target_key, higher_is_better, unit in (
        ("throughput", "throughput_tps", "throughput_min_tps", True, "tok/s"),
        ("success_rate", "success_rate", "success_rate_min_percent", True, "%"),
    ):
        threshold = targets.get(target_key)
        if threshold is None:
            continue
        actual = metrics.get(metric_key)
        checks[name] = {
            "actual": actual, "target": threshold, "unit": unit,
            "met": actual >= threshold if higher_is_better and isinstance(actual, (int, float)) else None,
        }
    evaluated = [item["met"] for item in checks.values() if item["met"] is not None]
    return {"met": all(evaluated) if evaluated else None, "checks": checks}


def _apply_capacity_metrics(record: dict) -> bool:
    """Derive stable capacity and the first SLO/saturation boundary from a rate sweep."""
    stages = record.get("rate_stage_results") or []
    metrics = record.get("metrics")
    if not stages or not isinstance(metrics, dict):
        return False
    if not any(
        isinstance((stage.get("metrics") or {}).get(key), (int, float))
        for stage in stages for key in ("throughput_rps", "success_rate")
    ):
        return False
    targets = record.get("sla_targets") or {}
    rows = []
    for stage in sorted(stages, key=lambda item: item.get("rate") or 0):
        rate = stage.get("rate")
        stage_metrics = stage.get("metrics") or {}
        achieved = stage_metrics.get("throughput_rps")
        success = stage_metrics.get("success_rate")
        target_success = targets.get("success_rate_min_percent", 99.0)
        sla = _sla_evaluation(stage_metrics, {**targets, "success_rate_min_percent": target_success})
        load_met = (
            achieved >= rate * 0.95
            if isinstance(rate, (int, float)) and isinstance(achieved, (int, float))
            else None
        )
        stable = sla["met"] is not False and load_met is not False
        # A stage without either achieved request rate or success rate cannot prove stability.
        if achieved is None and success is None:
            stable = False
        rows.append({
            "offered_rate_rps": rate,
            "achieved_rate_rps": achieved,
            "success_rate": success,
            "stable": stable,
            "load_met": load_met,
            "sla": sla,
        })
    stable_rows = [row for row in rows if row["stable"] and isinstance(row["offered_rate_rps"], (int, float))]
    violation = next((row["offered_rate_rps"] for row in rows if not row["stable"]), None)
    saturation = next((row["offered_rate_rps"] for row in rows if row["load_met"] is False), None)
    maximum_stable = max((row["offered_rate_rps"] for row in stable_rows), default=None)
    goodput = max(
        (row["achieved_rate_rps"] for row in stable_rows if isinstance(row["achieved_rate_rps"], (int, float))),
        default=None,
    )
    analysis = {
        "method": "highest offered rate meeting configured SLOs, >=99% success by default, and >=95% offered-rate attainment",
        "maximum_stable_qps": maximum_stable,
        "slo_goodput_rps": goodput,
        "slo_violation_point": violation,
        "saturation_point": saturation,
        "rows": rows,
    }
    changed = metrics.get("capacity_analysis") != analysis
    metrics["capacity_analysis"] = analysis
    for key, value in {
        "maximum_stable_qps": maximum_stable,
        "slo_goodput_rps": goodput,
        "slo_violation_point": violation,
        "saturation_point": saturation,
    }.items():
        if value is not None:
            metrics[key] = value
    return changed


def _attach_rate_stage_observability(record: dict, observability: dict) -> None:
    """Align Prometheus samples to sequential open-loop stages and persist stage summaries."""
    stages = record.get("rate_stage_results") or []
    series = observability.get("series") or []
    if not stages or not series:
        return
    total_duration = sum(float(stage.get("duration") or 0) for stage in stages)
    try:
        window_end = datetime.fromisoformat(str(observability["window"]["end"]).replace("Z", "+00:00"))
    except (KeyError, TypeError, ValueError):
        return
    traffic_start = window_end - timedelta(seconds=total_duration)
    cursor = traffic_start
    for stage in stages:
        stage_end = cursor + timedelta(seconds=float(stage.get("duration") or 0))
        samples = []
        for point in series:
            try:
                timestamp = datetime.fromisoformat(str(point.get("timestamp")).replace("Z", "+00:00"))
            except (TypeError, ValueError):
                continue
            if cursor <= timestamp <= stage_end:
                samples.append(point)
        summary = {}
        metric_names = sorted({key for point in samples for key in point if key != "timestamp"})
        for metric_name in metric_names:
            values = sorted(float(point[metric_name]) for point in samples if isinstance(point.get(metric_name), (int, float)))
            if not values:
                continue
            pick = lambda fraction: values[min(len(values) - 1, max(0, math.ceil(len(values) * fraction) - 1))]
            summary[metric_name] = {
                "mean": sum(values) / len(values), "p50": pick(0.50),
                "p95": pick(0.95), "p99": pick(0.99), "max": values[-1],
            }
        stage["observability"] = {"window": {"start": cursor.isoformat(), "end": stage_end.isoformat()}, "summary": summary}
        stage_metrics = stage.setdefault("metrics", {})
        for source, target in (
            ("queue_depth", "queue_depth"), ("running_requests", "running_requests"),
            ("prefix_cache_hit_percent", "prefix_cache_hit_rate"),
            ("epp_inflight_requests", "epp_inflight_requests"),
        ):
            if isinstance((summary.get(source) or {}).get("mean"), (int, float)):
                stage_metrics[target] = summary[source]["mean"]
        cursor = stage_end


def _apply_guide_mechanism_metrics(record: dict) -> bool:
    metrics = record.get("metrics")
    if not isinstance(metrics, dict):
        return False
    mechanism = dict(metrics.get("mechanism_metrics") or {})
    configuration = _embedded_configuration(record)
    content = configuration.content if configuration is not None else (record.get("configuration") or record.get("spec") or {})
    guide = configuration.provider_ref if configuration is not None else content.get("guide")
    decode = content.get("decode") or content.get("serving") or {}
    prefill = content.get("prefill") or {}
    if guide == "pd-disaggregation" or prefill:
        prefill_replicas = prefill.get("replicaCount")
        prefill_tp = prefill.get("tensorParallelSize")
        decode_replicas = decode.get("replicaCount")
        decode_tp = decode.get("tensorParallelSize")
        mechanism["prefill_pool"] = {"replicas": prefill_replicas, "tensor_parallel_size": prefill_tp}
        mechanism["decode_pool"] = {"replicas": decode_replicas, "tensor_parallel_size": decode_tp}
        mechanism["pd_topology"] = f"{prefill_replicas or '—'}P×TP{prefill_tp or '—'} / {decode_replicas or '—'}D×TP{decode_tp or '—'}"
        if all(isinstance(value, int) for value in (prefill_replicas, prefill_tp, decode_replicas, decode_tp)):
            prefill_accelerators = prefill_replicas * prefill_tp
            decode_accelerators = decode_replicas * decode_tp
            mechanism["pd_accelerator_ratio"] = round(prefill_accelerators / decode_accelerators, 4) if decode_accelerators else None
        source = (content.get("officialGuide") or {}).get("source") or {}
        model_server = str(source.get("modelServer") or source.get("model_server") or "")
        mechanism["rdma_tcp_ucx_path"] = "NIXL / UCX (configured)" if "rdma" in model_server.lower() else "TCP / runtime default (configured)"
    variant = content.get("guideVariant") or ((content.get("officialGuide") or {}).get("source") or {}).get("variant")
    if guide == "tiered-prefix-cache" or variant:
        mechanism["cache_topology"] = variant or "HBM-only"
        mechanism["offload_enabled_disabled"] = "enabled" if variant and variant != "base" else "disabled"
        mechanism["connector_backend"] = "LMCache" if "lmcache" in str(variant).lower() else "Native" if variant and variant != "base" else "None"
    custom_parameters = content.get("customParameters") or []
    parameter_values = {str(item.get("name")): item.get("value") for item in custom_parameters if isinstance(item, dict)}
    block_size = next((item.get("value") for item in custom_parameters if item.get("name") == "block-size"), None)
    if block_size is not None:
        mechanism["block_size"] = block_size
    for target, names, unit in (
        ("cpu_cache_capacity", ("cpu-offload-gb", "cpu-cache-gb", "kv-cache-cpu-gb"), "GiB configured"),
        ("filesystem_capacity", ("filesystem-cache-gb", "fs-cache-gb", "kv-cache-fs-gb"), "GiB configured"),
    ):
        configured = next((parameter_values[name] for name in names if parameter_values.get(name) not in (None, "")), None)
        if configured is not None:
            try:
                configured = float(configured)
            except (TypeError, ValueError):
                pass
            mechanism[target] = {"value": configured, "unit": unit, "status": "configured"}
    router_config = content.get("router") or {}
    if router_config.get("peakPrefillThroughput") is not None:
        mechanism["calibration"] = {"peak_prefill_throughput": router_config["peakPrefillThroughput"], "status": "configured"}
    benchmark = record.get("benchmark") or (record.get("spec") or {}).get("benchmark") or {}
    shared_prefix = benchmark.get("shared_prefix") or {}
    if shared_prefix:
        groups = shared_prefix.get("num_groups")
        prompt_length = shared_prefix.get("system_prompt_len")
        if isinstance(groups, int) and isinstance(prompt_length, int):
            mechanism["working_set"] = {"value": groups * prompt_length, "unit": "unique prompt tokens", "status": "derived from workload"}
    observability = metrics.get("observability") or {}
    observed_capacity = observability.get("cache_config") or {}
    hbm_capacity = observed_capacity.get("hbm_capacity_tokens")
    effective_capacity = observed_capacity.get("effective_capacity_tokens")
    if isinstance(hbm_capacity, (int, float)):
        mechanism["hbm_capacity"] = {"value": hbm_capacity, "unit": "tokens", "status": "runtime reported"}
    if isinstance(effective_capacity, (int, float)):
        mechanism["effective_cache_capacity"] = {"value": effective_capacity, "unit": "tokens", "status": "runtime reported"}
    working_set = mechanism.get("working_set") or {}
    working_set_tokens = working_set.get("value") if isinstance(working_set, dict) else None
    if isinstance(working_set_tokens, (int, float)) and isinstance(hbm_capacity, (int, float)) and hbm_capacity > 0:
        mechanism["working_set_hbm_ratio"] = round(working_set_tokens / hbm_capacity, 4)
    if isinstance(working_set_tokens, (int, float)) and isinstance(effective_capacity, (int, float)) and effective_capacity > 0:
        mechanism["working_set_effective_capacity_ratio"] = round(working_set_tokens / effective_capacity, 4)
    rate_stages = record.get("rate_stage_results") or []
    distributions = metrics.get("latency_distributions") or {}
    itl = distributions.get("itl") or {}
    tpot = distributions.get("tpot") or {}
    latency_tail = {
        key: value for key, value in {
            "itl_p95_ms": itl.get("p95_ms"),
            "itl_p99_ms": itl.get("p99_ms"),
            "tpot_p95_ms": tpot.get("p95_ms"),
            "tpot_p99_ms": tpot.get("p99_ms"),
        }.items() if isinstance(value, (int, float))
    }
    if latency_tail:
        mechanism["itl_tpot_p95_p99"] = latency_tail
    itl_p95 = []
    for stage in rate_stages:
        distribution = ((stage.get("metrics") or {}).get("latency_distributions") or {}).get("itl") or {}
        if isinstance(distribution.get("p95_ms"), (int, float)):
            itl_p95.append(distribution["p95_ms"])
    if len(itl_p95) >= 2 and itl_p95[0]:
        mechanism["decode_interference_penalty"] = round((max(itl_p95[1:]) - itl_p95[0]) / itl_p95[0] * 100, 3)
    contract = dict(metrics.get("evidence_contract") or {})
    units = {
        "decode_interference_penalty": "%", "pd_accelerator_ratio": "ratio",
        "working_set": "unique prompt tokens", "kv_transfer_success_rate": "%",
        "transfer_bandwidth": "bytes/s", "offloaded_bytes": "bytes", "restored_bytes": "bytes",
        "offload_bandwidth": "bytes/s", "restore_bandwidth": "bytes/s",
        "hbm_hit_rate": "%", "lower_tier_hit_rate": "%", "miss_rate": "%",
        "hbm_cache_utilization": "%", "cpu_cache_utilization": "%",
        "kv_event_subscriber_coverage": "%", "index_lookup_latency": "ms p95",
        "working_set_hbm_ratio": "ratio", "working_set_effective_capacity_ratio": "ratio",
    }
    for key, value in mechanism.items():
        if key in contract or value in (None, [], {}):
            continue
        status = value.get("status", "derived") if isinstance(value, dict) else "derived"
        contract[key] = {
            "status": status,
            "value": value,
            **({"unit": units[key]} if key in units and not isinstance(value, dict) else {}),
            "source": "benchmark configuration and persisted benchmark-window measurements",
        }
    changed = metrics.get("mechanism_metrics") != mechanism or metrics.get("evidence_contract") != contract
    if mechanism:
        metrics["mechanism_metrics"] = mechanism
    if contract:
        metrics["evidence_contract"] = contract
    return changed


def _apply_diagnosis(record: dict) -> bool:
    metrics = record.get("metrics")
    if not isinstance(metrics, dict):
        return False
    mechanism = metrics.get("mechanism_metrics") or {}
    observability = metrics.get("observability") or {}
    summary = observability.get("summary") or {}
    capacity = metrics.get("capacity_analysis") or {}
    diagnoses = []

    def add(category, severity, diagnosis_summary, evidence, possible_cause, recommended_action):
        diagnoses.append({
            "category": category, "severity": severity, "diagnosis_summary": diagnosis_summary,
            "evidence": evidence, "possible_cause": possible_cause,
            "recommended_action": recommended_action,
        })

    if observability and observability.get("status") != "available":
        add("Data Availability", "info", "Benchmark-window system metrics are incomplete.", observability.get("reason") or "No Prometheus samples", "Monitoring was unavailable, warming, or the runtime did not export compatible metrics.", "Verify ServiceMonitor targets before rerunning the benchmark if these signals are required.")
    availability = (observability.get("availability") or {}).get("metrics") or {}
    embedded = _embedded_configuration(record)
    guide = observability.get("guide_type") or (embedded.provider_ref if embedded is not None else None) or record.get("guide") or (record.get("spec") or {}).get("guide")
    required_by_guide = {
        "optimized-baseline": ("prefix_cache_hit_percent", "per_endpoint.inflight_token_load"),
        "pd-disaggregation": ("router.pd_decision_rate_rps", "running_requests"),
        "precise-prefix-cache-routing": ("router.index_lookups_per_second", "router.index_lookup_latency_p95_ms"),
        "tiered-prefix-cache": ("external_prefix_cache_hit_percent", "per_pod.memory_working_set_bytes"),
    }
    missing_required = [
        key for key in required_by_guide.get(guide, ())
        if availability.get(key) != "available"
    ]
    if missing_required and not any(item["category"] == "Data Availability" for item in diagnoses):
        add(
            "Data Availability", "info",
            "One or more guide-critical runtime signals were not exported during the benchmark.",
            {"missing_metrics": missing_required},
            "The deployed Router, runtime, or monitoring stack does not expose a compatible series for this configuration.",
            "Check the metric availability map and enable the corresponding exporter before the next run.",
        )
    if capacity.get("slo_violation_point") is not None:
        add("Saturation", "warning", f"The first unstable stage occurred at {capacity['slo_violation_point']} req/s.", capacity.get("rows"), "Offered load exceeded an SLO or the endpoint stopped attaining at least 95% of offered rate.", "Use the maximum stable rate as the operating bound and inspect queue/resource evidence at the next stage.")
    queue_p99 = (summary.get("queue_depth") or {}).get("p99")
    if isinstance(queue_p99, (int, float)) and queue_p99 > 0:
        add("Queue Growth", "warning", "Requests queued during the benchmark window.", {"queue_depth_p99": queue_p99}, "Serving or routing capacity did not keep up with arrivals.", "Compare the first queueing stage with accelerator, KV-cache, and per-pod load.")
    if isinstance(metrics.get("error_rate"), (int, float)) and metrics["error_rate"] > 0:
        add("Timeout / Failure", "critical" if metrics["error_rate"] >= 5 else "warning", "The benchmark recorded failed requests.", {"error_rate_percent": metrics["error_rate"], "failure_count": metrics.get("failure_count")}, "Timeouts, backend errors, overload, or transfer failure may have occurred.", "Inspect benchmark, Router, model-server, and Kubernetes event logs before comparing throughput.")
    cache_hit = metrics.get("prefix_cache_hit_rate")
    load_cv = metrics.get("token_load_cv")
    if isinstance(cache_hit, (int, float)) and cache_hit < 20:
        add("Low Cache Locality", "warning", "Prefix cache locality remained low.", {"prefix_cache_hit_rate": cache_hit}, "The workload has little prefix reuse or affinity routing did not preserve locality.", "Validate the shared-prefix geometry and Router affinity plugin configuration.")
    if isinstance(load_cv, (int, float)) and load_cv > 0.25:
        add("Poor Token Load Balance", "warning", "Per-endpoint token work is imbalanced.", {"token_load_cv": load_cv}, "Affinity may be too sticky or the token-load scorer may not see current endpoint load.", "Inspect per-endpoint in-flight tokens and affinity relaxation behavior.")
    pd_ratio = mechanism.get("pd_decision_ratio")
    if isinstance(pd_ratio, (int, float)) and pd_ratio < 95:
        add("Prefill Interference Not Isolated", "warning", "Not all requests followed the intended P/D decision path.", {"pd_decision_ratio_percent": pd_ratio}, "The disaggregation decision plugin may be falling back or misconfigured.", "Validate the P/D decider, endpoint discovery, and KV connector readiness.")
    penalty = mechanism.get("decode_interference_penalty")
    if isinstance(penalty, (int, float)) and penalty > 20:
        add("Decode-bound", "warning", "Decode ITL degraded materially as offered load increased.", {"decode_interference_penalty_percent": penalty}, "Decode capacity or KV pressure may be limiting isolation.", "Increase Decode share or reduce Prefill interference, then rerun the same rate sweep.")
    if guide == "pd-disaggregation" and "rdma" in str(mechanism.get("rdma_tcp_ucx_path", "")).lower() and mechanism.get("kv_transfer_success_rate") is None:
        add("Transfer-bound", "warning", "The configured RDMA/NIXL path did not expose transfer completion evidence.", {"configured_path": mechanism.get("rdma_tcp_ucx_path")}, "NIXL metrics may be disabled, unscripted, or no KV handoff occurred.", "Verify vLLM NIXL Prometheus metrics and exercise at least one successful prefill-to-decode handoff.")
    if guide == "precise-prefix-cache-routing":
        lookups = mechanism.get("index_lookups")
        if not isinstance(lookups, (int, float)) or lookups <= 0:
            add("Precise Index Unhealthy", "warning", "No precise KV-index lookup activity was observed.", {"index_lookups_per_second": lookups}, "The precise scorer may be disabled, metrics may be disabled, or requests bypassed EPP.", "Enable KV index metrics and verify that benchmark traffic uses the precise Router endpoint.")
        event_errors = mechanism.get("kv_event_errors")
        if isinstance(event_errors, (int, float)) and event_errors > 0:
            add("Stale Index / Recovery Failure", "critical", "KV-event processing errors were observed.", {"kv_event_error_rate_rps": event_errors}, "The ZMQ event stream or subscriber is unhealthy.", "Inspect EPP KV-event logs and subscriber connectivity before interpreting precise-routing gains.")
    if guide == "tiered-prefix-cache":
        if mechanism.get("offload_enabled_disabled") == "enabled" and not (isinstance(mechanism.get("offloaded_bytes"), (int, float)) and mechanism["offloaded_bytes"] > 0):
            add("CPU Offload Not Observed", "warning", "The tiered configuration was enabled but no offload traffic was measured.", {"offloaded_bytes": mechanism.get("offloaded_bytes"), "cache_topology": mechanism.get("cache_topology")}, "The workload may not exceed HBM capacity or the connector metric is unavailable.", "Increase cache pressure and verify vLLM kv_offload_total_bytes is exported with transfer_type labels.")
        effective_hit = mechanism.get("effective_prefix_hit_rate")
        if isinstance(effective_hit, (int, float)) and effective_hit < 20:
            add("Low Effective Cache Hit", "warning", "Effective prefix-cache hit rate remained low.", {"effective_prefix_hit_rate": effective_hit}, "The lower tier may not retain the workload's reuse set or restore latency may prevent reuse.", "Inspect offload/restore traffic and rerun with repeated prefixes after warmup.")
    if not diagnoses and "diagnoses" not in metrics:
        return False
    changed = metrics.get("diagnoses") != diagnoses
    metrics["diagnoses"] = diagnoses
    return changed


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


def _geometric_mean(values: list[float]) -> float | None:
    positive = [value for value in values if value > 0]
    if not positive:
        return None
    return round(math.exp(sum(math.log(value) for value in positive) / len(positive)), 4)


def _matrix_comparison(guide_results: list[dict], baseline_results: list[dict]) -> dict | None:
    """Aggregate a guide/baseline ISL x OSL x concurrency matrix into whitepaper-style
    statistics: a per-(isl, osl, concurrency) ratio table, its geometric mean per metric
    (both mean and p99 latency), and suite-normalized throughput (total output tokens over
    total measured duration, guide vs baseline) across every matched point.
    """
    baseline_by_point = {
        (item.get("isl"), item.get("osl")): item for item in baseline_results if item.get("status") == "succeeded"
    }
    metric_keys = ("throughput_tps", "ttft_ms", "tpot_ms", "request_latency_ms")
    distribution_names = {"ttft_ms": "ttft", "tpot_ms": "tpot", "request_latency_ms": "request_latency"}
    per_case_ratios: dict[str, list[float]] = {key: [] for key in metric_keys}
    per_case_ratios_p90: dict[str, list[float]] = {key: [] for key in metric_keys}
    per_case_ratios_p99: dict[str, list[float]] = {key: [] for key in metric_keys}
    grouped: dict[str, dict[str, dict[str, list[float]]]] = {"isl": {}, "osl": {}, "concurrency": {}}
    rows: list[dict] = []
    guide_output_tokens_total = 0.0
    guide_duration_total = 0.0
    baseline_output_tokens_total = 0.0
    baseline_duration_total = 0.0

    for guide_point in guide_results:
        if guide_point.get("status") != "succeeded":
            continue
        baseline_point = baseline_by_point.get((guide_point.get("isl"), guide_point.get("osl")))
        if baseline_point is None:
            continue
        baseline_stages = baseline_point.get("stage_metrics") or []
        for stage_index, guide_stage in enumerate(guide_point.get("stage_metrics") or []):
            baseline_stage = next(
                (item for item in baseline_stages if item.get("concurrency") == guide_stage.get("concurrency")),
                baseline_stages[stage_index] if stage_index < len(baseline_stages) else None,
            )
            if baseline_stage is None:
                continue
            guide_metrics = guide_stage.get("metrics") or {}
            baseline_metrics = baseline_stage.get("metrics") or {}
            guide_distributions = guide_metrics.get("latency_distributions") or {}
            baseline_distributions = baseline_metrics.get("latency_distributions") or {}
            row = {
                "isl": guide_point.get("isl"), "osl": guide_point.get("osl"),
                "concurrency": guide_stage.get("concurrency"), "num_requests": guide_stage.get("num_requests"),
                "guide": {key: guide_metrics.get(key) for key in metric_keys},
                "baseline": {key: baseline_metrics.get(key) for key in metric_keys},
                "ratio": {}, "ratio_p99": {},
            }
            for metric_key in metric_keys:
                distribution_name = distribution_names.get(metric_key)
                if distribution_name is None:
                    guide_value = guide_metrics.get(metric_key)
                    baseline_value = baseline_metrics.get(metric_key)
                    guide_value_p99 = guide_value
                    baseline_value_p99 = baseline_value
                else:
                    guide_value = (guide_distributions.get(distribution_name) or {}).get("mean_ms")
                    baseline_value = (baseline_distributions.get(distribution_name) or {}).get("mean_ms")
                    guide_value_p99 = (guide_distributions.get(distribution_name) or {}).get("p99_ms")
                    baseline_value_p99 = (baseline_distributions.get(distribution_name) or {}).get("p99_ms")
                if isinstance(guide_value, (int, float)) and isinstance(baseline_value, (int, float)) and baseline_value:
                    ratio = guide_value / baseline_value
                    row["ratio"][metric_key] = round(ratio, 4)
                    per_case_ratios[metric_key].append(ratio)
                    for group_name, group_value in (("isl", row["isl"]), ("osl", row["osl"]), ("concurrency", row["concurrency"])):
                        grouped[group_name].setdefault(str(group_value), {}).setdefault(metric_key, []).append(ratio)
                if isinstance(guide_value_p99, (int, float)) and isinstance(baseline_value_p99, (int, float)) and baseline_value_p99:
                    ratio_p99 = guide_value_p99 / baseline_value_p99
                    row["ratio_p99"][metric_key] = round(ratio_p99, 4)
                    per_case_ratios_p99[metric_key].append(ratio_p99)
            rows.append(row)
            guide_total_output = guide_metrics.get("total_output_tokens")
            guide_duration = guide_metrics.get("benchmark_time_seconds")
            baseline_total_output = baseline_metrics.get("total_output_tokens")
            baseline_duration = baseline_metrics.get("benchmark_time_seconds")
            if isinstance(guide_total_output, (int, float)) and isinstance(guide_duration, (int, float)) and guide_duration:
                guide_output_tokens_total += guide_total_output
                guide_duration_total += guide_duration
            if isinstance(baseline_total_output, (int, float)) and isinstance(baseline_duration, (int, float)) and baseline_duration:
                baseline_output_tokens_total += baseline_total_output
                baseline_duration_total += baseline_duration

    if not rows:
        return None

    guide_suite_throughput = guide_output_tokens_total / guide_duration_total if guide_duration_total else None
    baseline_suite_throughput = baseline_output_tokens_total / baseline_duration_total if baseline_duration_total else None
    suite_normalized_throughput_ratio = (
        round(guide_suite_throughput / baseline_suite_throughput, 5)
        if guide_suite_throughput and baseline_suite_throughput
        else None
    )

    return {
        "case_count": len(rows),
        "rows": rows,
        "geometric_mean_ratio": {key: mean for key, values in per_case_ratios.items() if (mean := _geometric_mean(values)) is not None},
        "geometric_mean_ratio_p99": {key: mean for key, values in per_case_ratios_p99.items() if (mean := _geometric_mean(values)) is not None},
        "suite_normalized_throughput_ratio": suite_normalized_throughput_ratio,
        "grouped_ratio": {
            group_name: {
                group_value: {metric_key: round(sum(values) / len(values), 4) for metric_key, values in metrics.items()}
                for group_value, metrics in groups.items()
            }
            for group_name, groups in grouped.items()
        },
    }


def _rate_stage_comparison(guide_stages: list[dict], baseline_stages: list[dict]) -> dict | None:
    """Aggregate a guide/baseline open-loop rate-ramp run into the same whitepaper-style
    per-stage ratio table as `_matrix_comparison`, keyed by target rate instead of
    (isl, osl, concurrency). Guide-agnostic: works for any pair of `shared_prefix` runs
    regardless of which Guide/provider produced them.
    """
    if not guide_stages or not baseline_stages:
        return None
    metric_keys = ("throughput_tps", "ttft_ms", "tpot_ms", "request_latency_ms")
    distribution_names = {"ttft_ms": "ttft", "tpot_ms": "tpot", "request_latency_ms": "request_latency"}
    per_case_ratios: dict[str, list[float]] = {key: [] for key in metric_keys}
    per_case_ratios_p90: dict[str, list[float]] = {key: [] for key in metric_keys}
    per_case_ratios_p99: dict[str, list[float]] = {key: [] for key in metric_keys}
    rows: list[dict] = []
    guide_output_tokens_total = 0.0
    guide_duration_total = 0.0
    baseline_output_tokens_total = 0.0
    baseline_duration_total = 0.0

    for stage_index, guide_stage in enumerate(guide_stages):
        baseline_stage = next(
            (item for item in baseline_stages if item.get("rate") == guide_stage.get("rate")),
            baseline_stages[stage_index] if stage_index < len(baseline_stages) else None,
        )
        if baseline_stage is None:
            continue
        guide_metrics = guide_stage.get("metrics") or {}
        baseline_metrics = baseline_stage.get("metrics") or {}
        guide_distributions = guide_metrics.get("latency_distributions") or {}
        baseline_distributions = baseline_metrics.get("latency_distributions") or {}
        row = {
            "rate": guide_stage.get("rate"), "duration": guide_stage.get("duration"),
            "guide": {}, "guide_p90": {}, "guide_p99": {},
            "baseline": {}, "baseline_p90": {}, "baseline_p99": {},
            "ratio": {}, "ratio_p90": {}, "ratio_p99": {},
        }
        for metric_key in metric_keys:
            distribution_name = distribution_names.get(metric_key)
            if distribution_name is None:
                guide_value = guide_metrics.get(metric_key)
                baseline_value = baseline_metrics.get(metric_key)
                guide_value_p90 = guide_value
                baseline_value_p90 = baseline_value
                guide_value_p99 = guide_value
                baseline_value_p99 = baseline_value
            else:
                guide_value = (guide_distributions.get(distribution_name) or {}).get("mean_ms")
                baseline_value = (baseline_distributions.get(distribution_name) or {}).get("mean_ms")
                guide_value_p90 = (guide_distributions.get(distribution_name) or {}).get("p90_ms")
                baseline_value_p90 = (baseline_distributions.get(distribution_name) or {}).get("p90_ms")
                guide_value_p99 = (guide_distributions.get(distribution_name) or {}).get("p99_ms")
                baseline_value_p99 = (baseline_distributions.get(distribution_name) or {}).get("p99_ms")
            if isinstance(guide_value, (int, float)):
                row["guide"][metric_key] = round(guide_value, 4)
            if isinstance(baseline_value, (int, float)):
                row["baseline"][metric_key] = round(baseline_value, 4)
            if isinstance(guide_value_p90, (int, float)):
                row["guide_p90"][metric_key] = round(guide_value_p90, 4)
            if isinstance(baseline_value_p90, (int, float)):
                row["baseline_p90"][metric_key] = round(baseline_value_p90, 4)
            if isinstance(guide_value_p99, (int, float)):
                row["guide_p99"][metric_key] = round(guide_value_p99, 4)
            if isinstance(baseline_value_p99, (int, float)):
                row["baseline_p99"][metric_key] = round(baseline_value_p99, 4)
            if isinstance(guide_value, (int, float)) and isinstance(baseline_value, (int, float)) and baseline_value:
                ratio = guide_value / baseline_value
                row["ratio"][metric_key] = round(ratio, 4)
                per_case_ratios[metric_key].append(ratio)
            if isinstance(guide_value_p90, (int, float)) and isinstance(baseline_value_p90, (int, float)) and baseline_value_p90:
                ratio_p90 = guide_value_p90 / baseline_value_p90
                row["ratio_p90"][metric_key] = round(ratio_p90, 4)
                per_case_ratios_p90[metric_key].append(ratio_p90)
            if isinstance(guide_value_p99, (int, float)) and isinstance(baseline_value_p99, (int, float)) and baseline_value_p99:
                ratio_p99 = guide_value_p99 / baseline_value_p99
                row["ratio_p99"][metric_key] = round(ratio_p99, 4)
                per_case_ratios_p99[metric_key].append(ratio_p99)
        rows.append(row)
        guide_total_output = guide_metrics.get("total_output_tokens")
        guide_duration = guide_metrics.get("benchmark_time_seconds")
        baseline_total_output = baseline_metrics.get("total_output_tokens")
        baseline_duration = baseline_metrics.get("benchmark_time_seconds")
        if isinstance(guide_total_output, (int, float)) and isinstance(guide_duration, (int, float)) and guide_duration:
            guide_output_tokens_total += guide_total_output
            guide_duration_total += guide_duration
        if isinstance(baseline_total_output, (int, float)) and isinstance(baseline_duration, (int, float)) and baseline_duration:
            baseline_output_tokens_total += baseline_total_output
            baseline_duration_total += baseline_duration

    if not rows:
        return None

    guide_suite_throughput = guide_output_tokens_total / guide_duration_total if guide_duration_total else None
    baseline_suite_throughput = baseline_output_tokens_total / baseline_duration_total if baseline_duration_total else None
    suite_normalized_throughput_ratio = (
        round(guide_suite_throughput / baseline_suite_throughput, 5)
        if guide_suite_throughput and baseline_suite_throughput
        else None
    )

    return {
        "stage_count": len(rows),
        "rows": rows,
        "geometric_mean_ratio": {key: mean for key, values in per_case_ratios.items() if (mean := _geometric_mean(values)) is not None},
        "geometric_mean_ratio_p90": {key: mean for key, values in per_case_ratios_p90.items() if (mean := _geometric_mean(values)) is not None},
        "geometric_mean_ratio_p99": {key: mean for key, values in per_case_ratios_p99.items() if (mean := _geometric_mean(values)) is not None},
        "suite_normalized_throughput_ratio": suite_normalized_throughput_ratio,
    }


def _comparison_report(workflow: dict) -> dict:
    by_id = {case["id"]: case for case in workflow["cases"]}
    comparisons = []
    for case in workflow["cases"]:
        if case["kind"] != "guide":
            continue
        guide_metrics = case.get("metrics") or {}
        guide_matrix = case.get("matrix_results") or []
        guide_rate_stages = case.get("rate_stage_results") or []
        baseline_case_ids = case.get("baseline_case_ids") or (
            [case["baseline_case_id"]] if case.get("baseline_case_id") else []
        )
        baselines = [by_id[item] for item in baseline_case_ids if item in by_id] or [None]
        for baseline in baselines:
            guide_configuration = _configuration_facts(case)
            baseline_configuration = _configuration_facts(baseline) if baseline else {}
            baseline_metrics = baseline.get("metrics") if baseline else {}
            baseline_matrix = (baseline.get("matrix_results") if baseline else None) or []
            baseline_rate_stages = (baseline.get("rate_stage_results") if baseline else None) or []
            guide_mechanism = guide_metrics.get("mechanism_metrics") or {}
            baseline_mechanism = (baseline_metrics or {}).get("mechanism_metrics") or {}
            comparisons.append({
                "workload_id": case["workload_ids"][0],
                "scenario_id": case.get("scenario_id"),
                "scenario_name": case.get("scenario_name"),
                "sla": _sla_evaluation(guide_metrics, case.get("sla_targets") or {}),
                "guide": guide_configuration.get("guide"),
                "guide_configuration": guide_configuration,
                "baseline_configuration": baseline_configuration,
                "guide_case_id": case["id"],
                "baseline_case_id": baseline.get("id") if baseline else None,
                "baseline_type": baseline.get("baseline_type", "direct-vllm") if baseline else None,
                "parity": _comparison_parity(guide_configuration, baseline_configuration) if baseline else {"valid": False, "checks": {}},
                "guide_metrics": guide_metrics,
                "baseline_metrics": baseline_metrics or {},
                "delta_percent": {
                    metric: round((guide_metrics[metric] - baseline_metrics[metric]) / baseline_metrics[metric] * 100, 2)
                    for metric in (
                        "throughput_tps", "input_throughput_tps", "throughput_rps",
                        "ttft_ms", "itl_ms", "tpot_ms", "request_latency_ms", "error_rate",
                        "maximum_stable_qps", "slo_goodput_rps", "prefix_cache_hit_rate", "token_load_cv",
                    )
                    if isinstance(guide_metrics.get(metric), (int, float)) and isinstance((baseline_metrics or {}).get(metric), (int, float)) and baseline_metrics[metric]
                },
                "mechanism_delta_percent": {
                    metric: round((guide_mechanism[metric] - baseline_mechanism[metric]) / baseline_mechanism[metric] * 100, 2)
                    for metric in set(guide_mechanism) & set(baseline_mechanism)
                    if isinstance(guide_mechanism.get(metric), (int, float))
                    and isinstance(baseline_mechanism.get(metric), (int, float))
                    and baseline_mechanism[metric]
                },
                "matrix_statistics": _matrix_comparison(guide_matrix, baseline_matrix) if guide_matrix and baseline_matrix else None,
                "rate_stage_statistics": _rate_stage_comparison(guide_rate_stages, baseline_rate_stages) if guide_rate_stages and baseline_rate_stages else None,
            })
    topology_comparisons = []
    if workflow.get("compare_configurations", True):
        guides = [case for case in workflow["cases"] if case.get("kind") == "guide"]
        for left_index, left in enumerate(guides):
            for right in guides[left_index + 1:]:
                if left.get("scenario_id") != right.get("scenario_id"):
                    continue
                left_facts = _configuration_facts(left)
                right_facts = _configuration_facts(right)
                left_metrics = left.get("metrics") or {}
                right_metrics = right.get("metrics") or {}
                topology_comparisons.append({
                    "left_case_id": left["id"],
                    "right_case_id": right["id"],
                    "left": left_facts,
                    "right": right_facts,
                    "left_metrics": left_metrics,
                    "right_metrics": right_metrics,
                    "ratio": {
                        metric: round(left_metrics[metric] / right_metrics[metric], 4)
                        for metric in (
                            "throughput_tps", "input_throughput_tps", "throughput_rps",
                            "ttft_ms", "itl_ms", "tpot_ms", "request_latency_ms", "error_rate",
                        )
                        if isinstance(left_metrics.get(metric), (int, float))
                        and isinstance(right_metrics.get(metric), (int, float))
                        and right_metrics[metric]
                    },
                    "matrix_statistics": _matrix_comparison(
                        left.get("matrix_results") or [], right.get("matrix_results") or []
                    ) if left.get("matrix_results") and right.get("matrix_results") else None,
                    "rate_stage_statistics": _rate_stage_comparison(
                        left.get("rate_stage_results") or [], right.get("rate_stage_results") or []
                    ) if left.get("rate_stage_results") and right.get("rate_stage_results") else None,
                })
    return {
        "generated_at": _now(),
        "comparisons": comparisons,
        "topology_comparisons": topology_comparisons,
    }


def _comparison_report_needs_refresh(report: dict | None) -> bool:
    """Detect reports created before rate-stage absolutes/config identities were persisted."""
    if not report:
        return True
    for comparison in report.get("comparisons") or []:
        if "parity" not in comparison or "mechanism_delta_percent" not in comparison:
            return True
        statistics = comparison.get("rate_stage_statistics") or {}
        if statistics.get("rows") and (
            not comparison.get("guide_configuration")
            or not comparison.get("baseline_configuration")
            or any("guide" not in row or "baseline" not in row for row in statistics["rows"])
        ):
            return True
    return False



async def _execute_shared_pods_baseline_case(workflow: dict, case: dict) -> None:
    """Benchmark a `kubernetes-service` baseline by reusing its sibling Guide case's already-
    ready deployment execution and hitting the Guide's registered baseline endpoint (a plain
    Kubernetes Service bypassing the routing layer) instead of provisioning a second deployment.

    This only works for Guide providers that expose `endpoint.baseline_url` on readiness
    (currently precise-prefix-cache-routing) -- reusing the same, already-warmed pods is the
    only way to match a Guide's own "vs a stock Kubernetes Service" benchmark methodology; a
    separately-deployed baseline would start from unrelated cache state and cost a second
    deployment's worth of accelerators. Never owns a deployment, so the shared cleanup guard
    (`_should_cleanup_deployment`) naturally leaves the reused deployment alone.
    """
    guide_case = next(
        (
            item for item in workflow["cases"]
            if item["id"] == case.get("dependent_guide_case_id")
            or case["id"] in (item.get("baseline_case_ids") or [])
        ),
        None,
    )
    if guide_case is None or not guide_case.get("execution_id"):
        case.update(
            status="failed", error="no ready Guide deployment is available to reuse for this baseline",
            finished_at=_now(),
        )
        _save(workflow)
        return
    execution = _store.get_execution(guide_case["execution_id"])
    if execution is None or execution.status != DeploymentStatus.READY or execution.endpoint is None:
        case.update(status="failed", error="the reused Guide deployment execution is not ready", finished_at=_now())
        _save(workflow)
        return
    if not execution.endpoint.baseline_url:
        case.update(
            status="failed",
            error="this Guide does not expose a kubernetes-service baseline endpoint for comparison",
            finished_at=_now(),
        )
        _save(workflow)
        return
    case.update(
        status="benchmarking", started_at=case.get("started_at") or _now(), execution_id=guide_case["execution_id"],
        namespace=execution.namespace, endpoint=execution.endpoint.baseline_url,
        endpoint_kind="kubernetes-service", error=None,
    )
    workflow["active_case_id"] = case["id"]
    _save(workflow)
    benchmark_spec = case.get("benchmark") or case["spec"]["benchmark"]
    try:
        benchmark = await create_run(EvaluateRunRequest(
            deployment_execution_id=guide_case["execution_id"],
            specification_file=_benchmark_specification(case),
            harness=benchmark_spec["harness"], workload=benchmark_spec["workload"],
            parallelism=benchmark_spec["parallelism"], wait_timeout_seconds=benchmark_spec["wait_timeout_seconds"],
            accelerator_profile=benchmark_spec.get("accelerator_profile"),
            storage_class_name=benchmark_spec.get("storage_class_name"),
            http_proxy=workflow["runtime"].get("http_proxy", ""),
            https_proxy=workflow["runtime"].get("https_proxy", ""),
            no_proxy=workflow["runtime"].get("no_proxy", ""),
            benchmark_source=workflow.get("benchmark_source"),
            matrix=benchmark_spec.get("matrix") or [],
            concurrency_stages=benchmark_spec.get("concurrency_stages") or [],
            warmup_requests=benchmark_spec.get("warmup_requests", 2),
            shared_prefix=benchmark_spec.get("shared_prefix"),
            workload_yaml=benchmark_spec.get("workload_yaml"),
            use_baseline_endpoint=True,
        ))
        case["evaluation_run_id"] = benchmark["id"]
        _save(workflow)
        result = await _wait_for_benchmark(benchmark["id"])
        case.update(
            status=result["status"], metrics=result.get("metrics", {}),
            matrix_results=result.get("matrix_results", []),
            rate_stage_results=result.get("rate_stage_results", []),
            result_output=result.get("output"), error=result.get("error"), finished_at=_now(),
        )
        _apply_capacity_metrics(case)
        _apply_guide_mechanism_metrics(case)
        _apply_diagnosis(case)
        case["resource_snapshot"] = await _kubernetes_resource_snapshot(
            workflow.get("cluster_session_id"), execution.namespace,
        )
        _save(workflow)
        if result["status"] != "succeeded":
            raise ValueError(result.get("error") or f"case {case['id']} failed")
    finally:
        # The candidate deliberately retains ownership until this dependent baseline finishes.
        # Clean exactly once here unless the user explicitly requested preservation.
        deployment_run_id = guide_case.get("deployment_run_id")
        deployment_case_id = guide_case.get("deployment_case_id")
        if not guide_case.get("preserve_deployment") and deployment_run_id and deployment_case_id:
            try:
                await deployment_run_manager.worker_for_run(deployment_run_id).clean_case(
                    deployment_run_id, deployment_case_id,
                )
            except ValueError as cleanup_error:
                guide_case["cleanup_error"] = str(cleanup_error)
                _save(workflow)


async def _execute_evaluation(workflow_id: str) -> None:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        return
    current_task = asyncio.current_task()
    registered_task = _workflow_tasks.get(workflow_id)
    if registered_task is not None and registered_task is not current_task and not registered_task.done():
        return
    workflow["status"] = "running"
    workflow["started_at"] = workflow.get("started_at") or _now()
    _save(workflow)
    try:
        for case in _ordered_evaluation_cases(workflow["cases"]):
            if case["status"] == "succeeded":
                continue
            if case["kind"] == "baseline" and case.get("baseline_type") == "kubernetes-service":
                await _execute_shared_pods_baseline_case(workflow, case)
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
                        owns_deployment = True
                        execution = _store.get_execution(ready_case.execution_id)
                        case.update(
                            status="benchmarking", deployment_case_id=ready_case.id,
                            execution_id=ready_case.execution_id,
                            namespace=execution.namespace if execution else None,
                            endpoint=execution.endpoint.url if execution and execution.endpoint else None,
                            endpoint_kind="direct" if ready_case.provider_ref == "baseline-vllm" else "routed",
                            error=None,
                        )
                    elif deployment.status.value not in {"failed", "cancelled", "cleaned"}:
                        owns_deployment = True
                        deployment_run_manager.resume_run(deployment.id)
                        case.update(status="deploying", error=None)
                        _save(workflow)
                        _deployment, ready_case = await _wait_for_deployment(deployment.id)
                        execution = _store.get_execution(ready_case.execution_id)
                        case.update(
                            status="benchmarking", deployment_case_id=ready_case.id,
                            execution_id=ready_case.execution_id,
                            namespace=execution.namespace if execution else None,
                            endpoint=execution.endpoint.url if execution and execution.endpoint else None,
                            endpoint_kind="direct" if ready_case.provider_ref == "baseline-vllm" else "routed",
                        )
            if ready_case is None:
                case.update(status="deploying", started_at=_now(), error=None)
            workflow["active_case_id"] = case["id"]
            _save(workflow)
            try:
                if ready_case is None:
                    configuration = _case_configuration(workflow, case)
                    deployment = await deployment_run_manager.start_run(DeploymentRunCreateRequest(
                        configurations=[configuration],
                        runtime_binding=_runtime_binding(workflow),
                        provenance={
                            "cluster_session_id": workflow["cluster_session_id"],
                            # DeploymentRunManager resolves the actual checkout
                            # from this session's durable cluster record.
                            "deployment_source": {"kind": "evaluation-cluster-source"},
                            "evaluate_workflow": True,
                            "preserve_deployment": bool(case.get("preserve_deployment")),
                        },
                    ))
                    owns_deployment = True
                    case["deployment_run_id"] = deployment.id
                    _share_suite_deployment(workflow, case, deployment.id)
                    _save(workflow)
                    _deployment, ready_case = await _wait_for_deployment(deployment.id)
                    execution = _store.get_execution(ready_case.execution_id)
                    case.update(
                        status="benchmarking", deployment_case_id=ready_case.id,
                        execution_id=ready_case.execution_id,
                        namespace=execution.namespace if execution else None,
                        endpoint=execution.endpoint.url if execution and execution.endpoint else None,
                        endpoint_kind="direct" if ready_case.provider_ref == "baseline-vllm" else "routed",
                    )
                _save(workflow)
                benchmark_spec = case.get("benchmark") or case["spec"]["benchmark"]
                benchmark = await create_run(EvaluateRunRequest(
                    deployment_execution_id=ready_case.execution_id,
                    specification_file=_benchmark_specification(case),
                    harness=benchmark_spec["harness"], workload=benchmark_spec["workload"],
                    parallelism=benchmark_spec["parallelism"], wait_timeout_seconds=benchmark_spec["wait_timeout_seconds"],
                    accelerator_profile=benchmark_spec.get("accelerator_profile"),
                    storage_class_name=benchmark_spec.get("storage_class_name"),
                    http_proxy=workflow["runtime"].get("http_proxy", ""),
                    https_proxy=workflow["runtime"].get("https_proxy", ""),
                    no_proxy=workflow["runtime"].get("no_proxy", ""),
                    benchmark_source=workflow.get("benchmark_source"),
                    matrix=benchmark_spec.get("matrix") or [],
                    concurrency_stages=benchmark_spec.get("concurrency_stages") or [],
                    warmup_requests=benchmark_spec.get("warmup_requests", 2),
                    shared_prefix=benchmark_spec.get("shared_prefix"),
                    workload_yaml=benchmark_spec.get("workload_yaml"),
                ))
                case["evaluation_run_id"] = benchmark["id"]
                _save(workflow)
                result = await _wait_for_benchmark(benchmark["id"])
                case.update(
                    status=result["status"], metrics=result.get("metrics", {}),
                    matrix_results=result.get("matrix_results", []),
                    rate_stage_results=result.get("rate_stage_results", []),
                    result_output=result.get("output"), error=result.get("error"), finished_at=_now(),
                )
                _apply_capacity_metrics(case)
                _apply_guide_mechanism_metrics(case)
                _apply_diagnosis(case)
                execution = _store.get_execution(ready_case.execution_id) if ready_case.execution_id else None
                case["resource_snapshot"] = await _kubernetes_resource_snapshot(
                    workflow.get("cluster_session_id"), execution.namespace if execution else None,
                )
                _save(workflow)
                if result["status"] != "succeeded":
                    raise ValueError(result.get("error") or f"case {case['id']} failed")
                benchmark_succeeded = True
            finally:
                has_same_pod_baseline = case["kind"] == "guide" and any(
                    item.get("baseline_type") == "kubernetes-service"
                    and item.get("dependent_guide_case_id") == case["id"]
                    and item.get("status") != "succeeded"
                    for item in workflow["cases"]
                )
                if (
                    _should_cleanup_deployment(
                        owns_deployment=owns_deployment,
                        benchmark_succeeded=benchmark_succeeded,
                        case=case,
                    )
                    and not (benchmark_succeeded and has_same_pod_baseline)
                    and not (benchmark_succeeded and _has_pending_suite_scenario(workflow, case))
                    and deployment is not None and ready_case is not None
                ):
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

_TERMINAL_EVALUATE_STATUSES = {"succeeded", "failed", "cancelled"}


def _deployment_usage_reason(execution_id: str) -> str | None:
    """Report why a deployment must not be deleted yet, if anything still uses it.

    Only unfinished work blocks deletion. Finished benchmarks keep their
    ``deployment_execution_id`` purely as a historical reference and stay
    readable after the deployment record is gone.
    """
    for record in _records("benchmark"):
        if (
            record.get("deployment_execution_id") == execution_id
            and record.get("status") not in _TERMINAL_EVALUATE_STATUSES
        ):
            return f"benchmark run {record['id']} is {record.get('status')} against this deployment"
    for workflow in _records("workflow"):
        if workflow.get("status") in _TERMINAL_EVALUATE_STATUSES:
            continue
        for case in workflow.get("cases", []):
            if (
                case.get("execution_id") == execution_id
                and case.get("status") not in _TERMINAL_EVALUATE_STATUSES
            ):
                return f"evaluation {workflow['id']} is {workflow.get('status')} against this deployment"
    return None


register_usage_probe("evaluate", _deployment_usage_reason)


def _metric_summary(result_root: Path, pattern: str = "summary_lifecycle_metrics.json") -> dict:
    summaries = list(result_root.rglob(pattern))
    if not summaries:
        return {}
    summary_file = max(summaries, key=lambda item: item.stat().st_mtime)
    payload = json.loads(summary_file.read_text(encoding="utf-8"))
    successes = payload.get("successes") or {}
    failures = payload.get("failures") or {}
    load = payload.get("load_summary") or {}
    latency = successes.get("latency") or {}
    throughput = successes.get("throughput") or {}
    token_lengths = {
        name: {
            key: value
            for key, source in {
                "mean": "mean", "min": "min", "max": "max", "p50": "median",
                "p75": "p75", "p90": "p90", "p95": "p95", "p99": "p99",
            }.items()
            if isinstance((value := (successes.get(source_name) or {}).get(source)), (int, float))
        }
        for name, source_name in {"input": "prompt_len", "output": "output_len"}.items()
    }
    success_count = successes.get("count") if isinstance(successes.get("count"), int) else 0
    failure_count = failures.get("count") if isinstance(failures.get("count"), int) else 0
    total_count = success_count + failure_count
    distributions = {
        name: _latency_distribution(latency.get(source) or {})
        for name, source in {
            "request_latency": "request_latency",
            "ttft": "time_to_first_token",
            "itl": "inter_token_latency",
            "tpot": "time_per_output_token",
            "ntpot": "normalized_time_per_output_token",
        }.items()
    }
    return {
        "throughput_tps": throughput.get("output_tokens_per_sec"),
        "input_throughput_tps": throughput.get("input_tokens_per_sec"),
        "total_throughput_tps": throughput.get("total_tokens_per_sec"),
        "throughput_rps": throughput.get("requests_per_sec"),
        "ttft_ms": distributions["ttft"].get("p50_ms"),
        "tpot_ms": distributions["tpot"].get("p50_ms"),
        "itl_ms": distributions["itl"].get("p50_ms"),
        "ntpot_ms": distributions["ntpot"].get("p50_ms"),
        "request_latency_ms": distributions["request_latency"].get("p50_ms"),
        "latency_distributions": distributions,
        "token_distributions": token_lengths,
        "total_input_tokens": (successes.get("prompt_tokens") or {}).get("total"),
        "total_output_tokens": (successes.get("output_tokens") or {}).get("total"),
        "success_count": success_count,
        "failure_count": failure_count,
        "request_count": total_count,
        "success_rate": round(success_count / total_count * 100, 3) if total_count else None,
        "error_rate": round(failure_count / total_count * 100, 3) if total_count else None,
        "scheduled_request_count": load.get("count"),
        "schedule_delay": _latency_distribution(load.get("schedule_delay") or {}),
        "benchmark_time_seconds": payload.get("benchmark_time_seconds"),
        "summary_path": str(summary_file),
    }


def _seconds_to_ms(value):
    return round(float(value) * 1000, 3) if isinstance(value, (int, float)) else None


def _latency_distribution(values: dict) -> dict:
    return {
        key: converted
        for key, source in {
            "mean_ms": "mean", "min_ms": "min", "max_ms": "max", "p50_ms": "median",
            "p75_ms": "p75", "p90_ms": "p90", "p95_ms": "p95", "p99_ms": "p99",
        }.items()
        if (converted := _seconds_to_ms(values.get(source))) is not None
    }


def _backfill_metric_summary(record: dict) -> bool:
    metrics = record.get("metrics")
    if not isinstance(metrics, dict):
        return False
    summary_path = metrics.get("summary_path")
    if not isinstance(summary_path, str) or not Path(summary_path).is_file():
        return False
    expanded = _metric_summary(Path(summary_path).parent)
    if not expanded:
        return False
    changed = False
    for key, value in expanded.items():
        if key not in metrics and value not in (None, {}, []):
            metrics[key] = value
            changed = True
    return changed


def _stage_metric_summary(result_root: Path, stage_index: int) -> dict:
    """Read one closed-loop concurrency stage's results out of a matrix-point run directory."""
    return _metric_summary(result_root, pattern=f"stage_{stage_index}_lifecycle_metrics.json")


def _matrix_workload_yaml(
    point: "WorkloadMatrixPoint", stages: list["ConcurrencyStage"], model: str, endpoint_url: str
) -> str:
    """Build an exact-length, closed-loop inference-perf workload for one ISL/OSL matrix point.

    Mirrors the methodology used by hand-built P/D disaggregation benchmarks: fixed (not
    sampled) input/output token lengths, `ignore_eos` so the server always emits the full
    output length, and a `type: concurrent` load with one stage per requested concurrency
    level so a single invocation covers the whole concurrency sweep for this ISL/OSL point.
    """
    workload = {
        "load": {
            "type": "concurrent",
            "stages": [
                {"concurrency_level": stage.concurrency, "num_requests": stage.num_requests}
                for stage in stages
            ],
        },
        "api": {"type": "completion", "streaming": True},
        "server": {"type": "vllm", "model_name": model, "base_url": endpoint_url, "ignore_eos": True},
        "tokenizer": {"pretrained_model_name_or_path": model},
        "data": {
            "type": "random",
            "input_distribution": {"min": point.isl, "max": point.isl, "mean": point.isl, "std_dev": 0},
            "output_distribution": {"min": point.osl, "max": point.osl, "mean": point.osl, "std_dev": 0},
        },
        "report": {
            "request_lifecycle": {"summary": True, "per_stage": True, "per_request": False},
        },
    }
    return yaml.safe_dump(workload, sort_keys=False)


def _shared_prefix_workload_yaml(spec: "SharedPrefixWorkloadSpec", model: str, endpoint_url: str) -> str:
    """Build an open-loop, shared-system-prompt inference-perf workload.

    Guide-agnostic counterpart to `_matrix_workload_yaml`: instead of a closed-loop sweep of
    exact-length random requests, this drives a poisson-arrival rate ramp (`load.stages`)
    against a small set of reused system-prompt groups (`data.type: shared_prefix`), stressing
    prefix-cache reuse/offloading on whichever deployment endpoint is under test. All rate
    stages run within a single llmdbenchmark invocation; each stage's results are read back
    individually via `_stage_metric_summary`, same as the matrix sweep's concurrency stages.
    """
    workload = {
        "load": {
            "type": "poisson",
            "interval": spec.interval,
            "stages": [{"rate": stage.rate, "duration": stage.duration} for stage in spec.stages],
        },
        "api": {"type": "completion", "streaming": True},
        "server": {"type": "vllm", "model_name": model, "base_url": endpoint_url, "ignore_eos": True},
        "tokenizer": {"pretrained_model_name_or_path": model},
        "data": {
            "type": "shared_prefix",
            "shared_prefix": {
                "num_groups": spec.num_groups,
                "num_prompts_per_group": spec.num_prompts_per_group,
                "system_prompt_len": spec.system_prompt_len,
                "question_len": spec.question_len,
                "output_len": spec.output_len,
                "enable_multi_turn_chat": spec.enable_multi_turn_chat,
            },
        },
        "report": {
            "request_lifecycle": {"summary": True, "per_stage": True, "per_request": False},
        },
    }
    return yaml.safe_dump(workload, sort_keys=False)


def _inline_workload_yaml(content: str, model: str, endpoint_url: str) -> str:
    """Bind a user-authored inference-perf workload to the selected deployment."""
    workload = validate_inline_workload(content)
    workload["server"] = {
        "type": "vllm",
        "model_name": model,
        "base_url": endpoint_url,
        "ignore_eos": True,
    }
    return yaml.safe_dump(workload, sort_keys=False)


async def _kubectl_json(arguments: list[str], environment: dict[str, str]) -> dict | None:
    process = await asyncio.create_subprocess_exec(
        "kubectl", *arguments, "-o", "json",
        env={**os.environ, **environment},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=5)
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()
        return None
    if process.returncode:
        return None
    try:
        return json.loads(stdout)
    except json.JSONDecodeError:
        return None


async def _kubectl_raw(path: str, environment: dict[str, str]) -> str | None:
    process = await asyncio.create_subprocess_exec(
        "kubectl", "get", "--raw", path,
        env={**os.environ, **environment},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=5)
    except TimeoutError:
        process.kill()
        await process.wait()
        return None
    return stdout.decode() if process.returncode == 0 else None


def _parse_xpumd_metrics(payload: str | None) -> dict | None:
    if not payload:
        return None
    wanted = {
        "hw_gpu_utilization_ratio": "utilization_ratio",
        "hw_memory_usage_bytes": "memory_used_bytes",
        "hw_memory_size_bytes": "memory_total_bytes",
        "hw_memory_utilization_ratio": "memory_utilization_ratio",
        "hw_power_watts": "power_watts",
        "hw_temperature_celsius": "temperature_celsius",
    }
    devices: dict[str, dict] = {}
    pattern = re.compile(r'^(\w+)\{([^}]*)\}\s+([-+\deE.]+)$')
    for line in payload.splitlines():
        match = pattern.match(line)
        if not match or match.group(1) not in wanted:
            continue
        labels = dict(re.findall(r'(\w+)="([^"]*)"', match.group(2)))
        if match.group(1) == "hw_gpu_utilization_ratio" and labels.get("hw_gpu_task") != "compute-all":
            continue
        device_id = labels.get("pci_bdf") or labels.get("hw_id")
        if not device_id:
            continue
        device = devices.setdefault(device_id, {"id": device_id, "name": labels.get("hw_name")})
        device[wanted[match.group(1)]] = float(match.group(3))
    if not devices:
        return None
    values = list(devices.values())
    utilization = [item["utilization_ratio"] for item in values if "utilization_ratio" in item]
    return {
        "source": "xpumd-direct", "captured_at": _now(), "scope": "cluster-device",
        "device_count": len(values), "devices": values,
        "average_utilization_ratio": sum(utilization) / len(utilization) if utilization else None,
        "maximum_utilization_ratio": max(utilization) if utilization else None,
    }


async def _kubernetes_resource_snapshot(session_id: str | None, namespace: str | None) -> dict | None:
    """Return configured allocation/capacity, not runtime utilization."""
    if not session_id:
        return None
    try:
        environment = deployment_runtime_overrides(session_id)
    except ValueError:
        return None
    pods = await _kubectl_json(["get", "pods", "-n", namespace], environment) if namespace else None
    nodes = await _kubectl_json(["get", "nodes"], environment)
    gpu_telemetry = _parse_xpumd_metrics(await _kubectl_raw(
        "/api/v1/namespaces/intel-xpumd/services/http:xpumd:8080/proxy/metrics", environment,
    ))
    if pods is None and nodes is None:
        return None
    pod_allocations = []
    requested_gpus = 0
    for pod in (pods or {}).get("items", []):
        containers = []
        for container in pod.get("spec", {}).get("containers", []):
            resources = container.get("resources") or {}
            requests = resources.get("requests") or {}
            limits = resources.get("limits") or {}
            requested_gpus += sum(
                int(value) for key, value in {**requests, **limits}.items()
                if ("gpu" in key.lower() or "xpu" in key.lower()) and str(value).isdigit()
            )
            containers.append({"name": container.get("name"), "requests": requests, "limits": limits})
        pod_allocations.append({
            "name": pod.get("metadata", {}).get("name"),
            "phase": pod.get("status", {}).get("phase"),
            "node": pod.get("spec", {}).get("nodeName"),
            "containers": containers,
        })
    node_capacity = []
    allocatable_gpus = 0
    for node in (nodes or {}).get("items", []):
        allocatable = node.get("status", {}).get("allocatable") or {}
        gpu_resources = {
            key: value for key, value in allocatable.items()
            if "gpu" in key.lower() or "xpu" in key.lower()
        }
        allocatable_gpus += sum(int(value) for value in gpu_resources.values() if str(value).isdigit())
        node_capacity.append({
            "name": node.get("metadata", {}).get("name"),
            "cpu": allocatable.get("cpu"), "memory": allocatable.get("memory"), "gpus": gpu_resources,
        })
    return {
        "source": "kubernetes-api", "captured_at": _now(),
        "namespace": namespace, "requested_gpus": requested_gpus,
        "allocatable_gpus": allocatable_gpus, "pods": pod_allocations, "nodes": node_capacity,
        "utilization_available": gpu_telemetry is not None, "gpu_telemetry": gpu_telemetry,
    }


def _managed_benchmark_root(
    repository: str = _BENCHMARK_REPOSITORY, revision: str = _BENCHMARK_REVISION
) -> Path:
    cache = Path(
        os.environ.get("LLM_D_BENCHMARK_CACHE_DIR", "~/.cache/llm-d-bench/backends")
    ).expanduser().resolve()
    source_key = (
        revision
        if repository == _BENCHMARK_REPOSITORY and revision == _BENCHMARK_REVISION
        else configuration_checksum({"repository": repository, "revision": revision}).removeprefix("sha256:")
    )
    return cache / "llmdbenchmark" / source_key


def _benchmark_ready(root: Path) -> bool:
    """True when the managed benchmark install is present *and* executable.

    A venv is not relocatable: its console scripts embed an absolute shebang. If the
    venv was ever moved after install, the script still exists but its interpreter
    points at a deleted path. Validate the shebang so such a broken install is
    detected and rebuilt rather than surfaced as a confusing ENOENT at exec time.
    """
    script = root / ".venv" / "bin" / "llmdbenchmark"
    if not script.is_file():
        return False
    try:
        shebang = script.read_text(encoding="utf-8").splitlines()[0]
    except (OSError, IndexError):
        return False
    if not shebang.startswith("#!"):
        return False
    interpreter = shebang[2:].strip()
    return bool(interpreter) and Path(interpreter).exists()


def _benchmark_runtime(
    repository: str = _BENCHMARK_REPOSITORY,
    revision: str = _BENCHMARK_REVISION,
    *,
    allow_configured: bool = True,
) -> tuple[str, Path] | None:
    configured = os.environ.get("LLM_D_BENCHMARK_EXECUTABLE", "").strip()
    configured_root = os.environ.get("LLM_D_BENCHMARK_ROOT", "").strip()
    if allow_configured and configured:
        executable = Path(configured).expanduser().resolve()
        root = Path(configured_root).expanduser().resolve() if configured_root else executable.parents[2]
        return (str(executable), root) if executable.is_file() and root.is_dir() else None
    executable = shutil.which("llmdbenchmark") if allow_configured else None
    if executable:
        root = Path(configured_root).expanduser().resolve() if configured_root else Path.cwd()
        return executable, root
    root = _managed_benchmark_root(repository, revision)
    executable_path = root / ".venv" / "bin" / "llmdbenchmark"
    return (str(executable_path), root) if _benchmark_ready(root) else None


def _install_benchmark(root: Path, repository: str, revision: str) -> None:
    root.parent.mkdir(parents=True, exist_ok=True)
    lock_path = root.parent / ".install.lock"
    with lock_path.open("w", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if _benchmark_ready(root):
            return
        # Drop any prior partial/broken install so it can be rebuilt atomically.
        shutil.rmtree(root, ignore_errors=True)
        temporary = Path(tempfile.mkdtemp(prefix=".llmdbenchmark-", dir=root.parent))
        try:
            clone = subprocess.run(
                ["git", "clone", "--no-checkout", repository, str(temporary)],
                capture_output=True, text=True, timeout=300, check=False,
            )
            if clone.returncode:
                raise RuntimeError(clone.stderr.strip() or "git clone failed")
            checkout = subprocess.run(
                ["git", "-C", str(temporary), "checkout", "--detach", revision],
                capture_output=True, text=True, timeout=120, check=False,
            )
            if checkout.returncode:
                raise RuntimeError(checkout.stderr.strip() or "git checkout failed")
            # Move the repository into its final location *before* creating the venv so
            # the venv and its console-script shebangs reference `root` rather than the
            # temporary directory (which is renamed away and deleted).
            os.replace(temporary, root)
            subprocess.run([sys.executable, "-m", "venv", str(root / ".venv")], timeout=120, check=True)
            install = subprocess.run(
                [
                    str(root / ".venv" / "bin" / "python"), "-m", "pip", "install",
                    "-e", str(root), _BENCHMARK_PLANNER,
                ],
                capture_output=True, text=True, timeout=1800, check=False,
            )
            if install.returncode:
                raise RuntimeError(install.stderr.strip()[-2000:] or "pip install failed")
            verify = subprocess.run(
                [
                    str(root / ".venv" / "bin" / "python"), "-c",
                    "import llmdbenchmark; from planner.capacity_planner import model_memory_req",
                ],
                capture_output=True, text=True, timeout=120, check=False,
            )
            if verify.returncode:
                raise RuntimeError(verify.stderr.strip()[-2000:] or "benchmark dependency verification failed")
        except BaseException:
            # Remove a partially built root so a later attempt starts clean.
            shutil.rmtree(root, ignore_errors=True)
            raise
        finally:
            shutil.rmtree(temporary, ignore_errors=True)


async def _prepare_benchmark_runtime(source: dict | None = None) -> tuple[str, Path]:
    resolved_repository = str((source or {}).get("resolved_repository") or "").strip()
    if resolved_repository:
        root = Path(resolved_repository).expanduser().resolve()
        if not root.is_dir():
            raise ValueError(f"cluster llm-d-benchmark source path is unavailable: {root}")
        if not _benchmark_ready(root):
            async with _benchmark_install_lock:
                if not _benchmark_ready(root):
                    await asyncio.to_thread(_install_benchmark_checkout, root)
        return str(root / ".venv" / "bin" / "llmdbenchmark"), root
    repository = str((source or {}).get("repository") or _BENCHMARK_REPOSITORY)
    revision = str((source or {}).get("revision") or _BENCHMARK_REVISION)
    allow_configured = source is None
    runtime = _benchmark_runtime(repository, revision, allow_configured=allow_configured)
    if runtime is not None:
        return runtime
    if allow_configured and os.environ.get("LLM_D_BENCHMARK_EXECUTABLE"):
        raise ValueError("configured LLM_D_BENCHMARK_EXECUTABLE or LLM_D_BENCHMARK_ROOT is unavailable")
    async with _benchmark_install_lock:
        root = _managed_benchmark_root(repository, revision)
        if not _benchmark_ready(root):
            await asyncio.to_thread(_install_benchmark, root, repository, revision)
        return str(root / ".venv" / "bin" / "llmdbenchmark"), root


def _install_benchmark_checkout(root: Path) -> None:
    """Install the CLI in the cluster-owned checkout without cloning another source tree."""
    lock_path = root.parent / f".{root.name}.install.lock"
    with lock_path.open("w", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if _benchmark_ready(root):
            return
        venv = root / ".venv"
        shutil.rmtree(venv, ignore_errors=True)
        subprocess.run([sys.executable, "-m", "venv", str(venv)], timeout=120, check=True)
        install = subprocess.run(
            [
                str(venv / "bin" / "python"), "-m", "pip", "install",
                "-e", str(root), _BENCHMARK_PLANNER,
            ],
            capture_output=True, text=True, timeout=1800, check=False,
        )
        if install.returncode:
            shutil.rmtree(venv, ignore_errors=True)
            raise RuntimeError(install.stderr.strip()[-2000:] or "benchmark dependency installation failed")
        verify = subprocess.run(
            [
                str(venv / "bin" / "python"), "-c",
                "import llmdbenchmark; from planner.capacity_planner import model_memory_req",
            ],
            capture_output=True, text=True, timeout=120, check=False,
        )
        if verify.returncode:
            shutil.rmtree(venv, ignore_errors=True)
            raise RuntimeError(verify.stderr.strip()[-2000:] or "benchmark dependency verification failed")


def _harness_proxy_environment(run: dict) -> dict[str, str]:
    environment: dict[str, str] = {}
    http_proxy = str(run.get("http_proxy") or os.environ.get("HTTP_PROXY") or os.environ.get("http_proxy") or "").strip()
    https_proxy = str(run.get("https_proxy") or os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy") or "").strip()
    no_proxy = str(run.get("no_proxy") or os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or "")
    no_proxy_entries = [entry.strip() for entry in no_proxy.split(",") if entry.strip()]
    for entry in ("localhost", "127.0.0.1", ".svc", ".cluster.local"):
        if entry not in no_proxy_entries:
            no_proxy_entries.append(entry)
    if http_proxy:
        environment.update(HTTP_PROXY=http_proxy, http_proxy=http_proxy)
    if https_proxy:
        environment.update(HTTPS_PROXY=https_proxy, https_proxy=https_proxy)
    if no_proxy_entries:
        normalized_no_proxy = ",".join(no_proxy_entries)
        environment.update(NO_PROXY=normalized_no_proxy, no_proxy=normalized_no_proxy)
    return environment


def _install_helm_proxy_wrapper(
    output: Path, environment: dict[str, str], proxy_environment: dict[str, str]
) -> None:
    """Give Helm external-network proxy settings without proxying Kubernetes clients."""
    helm = shutil.which("helm", path=environment.get("PATH"))
    proxies = {
        name: value for name, value in proxy_environment.items()
        if name in {"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"}
    }
    if not helm or not any(name.lower() in {"http_proxy", "https_proxy"} for name in proxies):
        return
    wrapper_directory = output / ".bin"
    wrapper_directory.mkdir(parents=True, exist_ok=True)
    wrapper = wrapper_directory / "helm"
    wrapper.write_text(
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        f"os.environ.update(json.loads({json.dumps(proxies)!r}))\n"
        f"os.execv({helm!r}, [{helm!r}, *sys.argv[1:]])\n",
        encoding="utf-8",
    )
    wrapper.chmod(0o700)
    environment["PATH"] = f"{wrapper_directory}{os.pathsep}{environment.get('PATH', '')}"


def _harness_proxy_override(proxy_environment: dict[str, str]) -> str | None:
    items = [
        {"name": name, "value": proxy_environment[name]}
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")
        if name in proxy_environment
    ]
    return f"harness.extraEnvVars={json.dumps(items, separators=(',', ':'))}" if items else None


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


def _execution_accelerator_profile(execution, configured: str | None = None) -> str | None:
    """Resolve a benchmark runtime profile from request or the deployment's DRA driver."""
    if configured:
        return configured
    driver_profiles = {
        "gpu.intel.com": "intel-xpu",
    }
    candidates: set[str] = set()
    xpu_runtime = False
    for artifact in execution.configuration_artifacts:
        try:
            content = json.loads(artifact.content or "{}")
        except json.JSONDecodeError:
            continue
        manifest = str((content.get("officialGuide") or {}).get("renderedManifest") or "")
        candidates.update(re.findall(
            r"^\s*deviceClassName:\s*['\"]?([a-z0-9.-]+)",
            manifest,
            flags=re.IGNORECASE | re.MULTILINE,
        ))
        runtime = content.get("runtime") or {}
        xpu_runtime = xpu_runtime or "xpu" in str(runtime.get("image") or "").lower()
        xpu_runtime = xpu_runtime or getattr(artifact, "provider_ref", "") == "baseline-vllm"
    accelerator_drivers = sorted(
        candidate for candidate in candidates if re.search(r"gpu|xpu|gaudi|tpu", candidate, flags=re.IGNORECASE)
    )
    if len(accelerator_drivers) == 1:
        return driver_profiles.get(accelerator_drivers[0])
    return "intel-xpu" if xpu_runtime else None


async def _terminate_process_group(process: asyncio.subprocess.Process) -> None:
    if process.returncode is not None:
        return
    os.killpg(process.pid, signal.SIGTERM)
    try:
        await asyncio.wait_for(process.wait(), timeout=10)
    except TimeoutError:
        os.killpg(process.pid, signal.SIGKILL)
        await process.wait()


async def _benchmark_kubectl_json(environment: dict[str, str], *arguments: str, stdin: bytes | None = None) -> dict:
    kubectl = environment.get("LLM_D_BENCH_KUBECTL_PATH") or shutil.which("kubectl")
    if not kubectl:
        raise RuntimeError("kubectl is required to prepare benchmark storage")
    process = await asyncio.create_subprocess_exec(
        kubectl,
        *arguments,
        env=environment,
        stdin=asyncio.subprocess.PIPE if stdin is not None else None,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate(stdin)
    if process.returncode:
        raise RuntimeError(stderr.decode(errors="replace").strip() or "kubectl command failed")
    return json.loads(stdout or b"{}") if stdout.strip() else {}


async def _prepare_benchmark_storage(
    run_id: str,
    namespace: str,
    environment: dict[str, str],
    configured_storage_class: str | None,
) -> tuple[str, str | None]:
    if configured_storage_class:
        return configured_storage_class, None
    storage_classes = await _benchmark_kubectl_json(environment, "get", "storageclass", "-o", "json")
    for item in storage_classes.get("items", []):
        annotations = (item.get("metadata") or {}).get("annotations") or {}
        if annotations.get("storageclass.kubernetes.io/is-default-class") == "true" or annotations.get(
            "storageclass.beta.kubernetes.io/is-default-class"
        ) == "true":
            return str(item["metadata"]["name"]), None
    target_node = os.environ.get("PRISM_K8S_TARGET_NODE", "").strip()
    storage_class = "prism-benchmark-local"
    volume_name = f"prism-benchmark-{run_id}"
    persistent_volume_spec = {
        "capacity": {"storage": "20Gi"},
        "accessModes": ["ReadWriteOnce"],
        "persistentVolumeReclaimPolicy": "Delete",
        "storageClassName": storage_class,
        "claimRef": {"namespace": namespace, "name": "workload-pvc"},
        "hostPath": {
            "path": f"/var/tmp/llm-d-prism/benchmarks/{run_id}",
            "type": "DirectoryOrCreate",
        },
    }
    if target_node:
        persistent_volume_spec["nodeAffinity"] = {
            "required": {
                "nodeSelectorTerms": [{
                    "matchExpressions": [{
                        "key": "kubernetes.io/hostname",
                        "operator": "In",
                        "values": [target_node],
                    }]
                }]
            }
        }
    manifest = {
        "apiVersion": "v1",
        "kind": "List",
        "items": [
            {
                "apiVersion": "storage.k8s.io/v1",
                "kind": "StorageClass",
                "metadata": {"name": storage_class},
                "provisioner": "kubernetes.io/no-provisioner",
                "reclaimPolicy": "Delete",
                "volumeBindingMode": "Immediate",
            },
            {
                "apiVersion": "v1",
                "kind": "PersistentVolume",
                "metadata": {"name": volume_name},
                "spec": persistent_volume_spec,
            },
        ],
    }
    await _benchmark_kubectl_json(
        environment,
        "apply",
        "--filename=-",
        "--output=json",
        stdin=json.dumps(manifest).encode(),
    )
    return storage_class, volume_name


async def _cleanup_benchmark_storage(
    namespace: str, volume_name: str | None, environment: dict[str, str]
) -> None:
    if not volume_name:
        return
    try:
        await _benchmark_kubectl_json(
            environment,
            "delete",
            "pvc",
            "workload-pvc",
            "--namespace",
            namespace,
            "--ignore-not-found=true",
            "--wait=false",
            "--output=json",
        )
    except (json.JSONDecodeError, RuntimeError):
        pass
    try:
        await _benchmark_kubectl_json(
            environment,
            "delete",
            "persistentvolume",
            volume_name,
            "--ignore-not-found=true",
            "--wait=false",
            "--output=json",
        )
    except (json.JSONDecodeError, RuntimeError):
        pass


async def _execute(run_id: str) -> None:
    run = _get("benchmark", run_id)
    if run is None:
        return
    run.update(status="running", started_at=_now())
    _save(run)
    process: asyncio.subprocess.Process | None = None
    benchmark_volume: str | None = None
    benchmark_namespace = ""
    environment: dict[str, str] = {}
    observability_started_at: str | None = None
    monitoring_enabled = False
    try:
        if run.get("workload_yaml"):
            validate_inline_workload(run["workload_yaml"])
        execution = _store.get_execution(run["deployment_execution_id"])
        if execution is None or execution.status != DeploymentStatus.READY or execution.endpoint is None:
            raise ValueError("deployment execution is not ready for evaluation")
        try:
            monitoring_status = await deployment_monitoring.enable(
                run["deployment_execution_id"]
            )
            monitoring_enabled = True
            metrics_ready = await wait_for_deployment_metrics(
                run["deployment_execution_id"]
            )
            run["monitoring"] = {
                "status": "ready" if metrics_ready else "warming",
                "enabled": True,
                "message": (
                    "Prometheus target is ready"
                    if metrics_ready
                    else "Monitoring is enabled but Prometheus has not reported a target yet"
                ),
                "resources": {
                    "servicemonitors": monitoring_status.get("servicemonitors", []),
                    "podmonitors": monitoring_status.get("podmonitors", []),
                },
            }
        except Exception as monitoring_error:
            run["monitoring"] = {
                "status": "unavailable",
                "enabled": False,
                "message": str(monitoring_error),
            }
        _save(run)
        endpoint_url = execution.endpoint.url
        if run.get("use_baseline_endpoint"):
            if not execution.endpoint.baseline_url:
                raise ValueError(
                    "this Guide deployment does not expose a kubernetes-service baseline endpoint for comparison"
                )
            endpoint_url = execution.endpoint.baseline_url
        session_id = execution.provenance.get("cluster_session_id")
        environment = {**os.environ, **deployment_runtime_overrides(session_id)} if session_id else dict(os.environ)
        harness_environment = _harness_proxy_environment(run)
        # The benchmark CLI only ever reaches loopback endpoints: the Kubernetes
        # API is accessed through an SSH/port-forward tunnel and the model
        # service through a kubectl port-forward. Strip proxy variables from the
        # local process; the Harness Pod receives explicit scenario values below.
        for proxy_var in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"):
            environment.pop(proxy_var, None)
        cli, benchmark_root = await _prepare_benchmark_runtime(run.get("benchmark_runtime"))
        output = _results_root / run_id
        output.mkdir(parents=True, exist_ok=True)
        _install_helm_proxy_wrapper(output, environment, harness_environment)
        benchmark_namespace = execution.namespace or "default"
        storage_class, benchmark_volume = await _prepare_benchmark_storage(
            run_id,
            benchmark_namespace,
            environment,
            run.get("storage_class_name"),
        )
        accelerator_profile = _execution_accelerator_profile(execution, run.get("accelerator_profile"))
        pod_proxy_override = _harness_proxy_override(harness_environment)
        observability_started_at = _now()

        def _base_command(workspace: Path) -> list[str]:
            command = [
                cli, "--spec", run["specification_file"], "--workspace", str(workspace), "run",
                "--endpoint-url", endpoint_url, "--model", _execution_model(execution),
                "--namespace", execution.namespace or "default", "--kubeconfig", environment.get("KUBECONFIG", ""),
                "--harness", run["harness"], "--parallelism", str(run["parallelism"]),
                "--wait-timeout", str(run["wait_timeout_seconds"]), "--output", "local",
            ]
            if accelerator_profile:
                command.extend(["--set", f"accelerator.profile={accelerator_profile}"])
            command.extend(["--set", f"storage.workloadPvc.storageClassName={storage_class}"])
            for version_override in _BENCHMARK_VERSION_OVERRIDES:
                command.extend(["--set", version_override])
            if pod_proxy_override:
                command.extend(["--set", pod_proxy_override])
            if not environment.get("KUBECONFIG"):
                command = [item for item in command if item != "--kubeconfig" and item != ""]
            return command

        matrix_points = run.get("matrix") or []
        if matrix_points:
            # ISL x OSL matrix: one llmdbenchmark invocation per (isl, osl) point, against a
            # generated exact-length workload whose concurrency stages are read back
            # individually afterwards (see _stage_metric_summary). Never touches the shared
            # llm-d-benchmark checkout's bundled workload/profiles files.
            stages = [ConcurrencyStage(**stage) for stage in (run.get("concurrency_stages") or [])] or list(_DEFAULT_CONCURRENCY_STAGES)
            model_name = _execution_model(execution)

            async def _run_workload(workspace: Path, workload_path: Path) -> tuple[int, str, str]:
                nonlocal process
                command = _base_command(workspace) + ["--workload-file-path", str(workload_path)]
                point_process = await asyncio.create_subprocess_exec(
                    *command,
                    cwd=str(benchmark_root),
                    env=environment,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    start_new_session=True,
                )
                process = point_process  # so a cancelled evaluation can terminate the in-flight matrix/warm-up subprocess
                point_stdout, point_stderr = await point_process.communicate()
                return (
                    point_process.returncode,
                    point_stdout.decode(errors="replace")[-4000:],
                    point_stderr.decode(errors="replace")[-4000:],
                )

            warmup_requests = int(run.get("warmup_requests", 2) or 0)
            if warmup_requests > 0:
                # One uncounted pass at the first point's ISL/OSL, low concurrency, so the
                # first *measured* point isn't the one paying for JIT/torch-compile cold start.
                # This does not clear prefix/KV cache state between matrix points -- it only
                # protects the first point from an unfair cold-start penalty relative to the
                # rest of the sweep.
                warmup_point = WorkloadMatrixPoint(**matrix_points[0])
                warmup_workspace = output / "warmup"
                warmup_workspace.mkdir(parents=True, exist_ok=True)
                warmup_workload_path = warmup_workspace / "workload.yaml"
                warmup_workload_path.write_text(
                    _matrix_workload_yaml(
                        warmup_point, [ConcurrencyStage(concurrency=1, num_requests=warmup_requests)],
                        model_name, endpoint_url,
                    ),
                    encoding="utf-8",
                )
                warmup_returncode, warmup_stdout, warmup_stderr = await _run_workload(warmup_workspace, warmup_workload_path)
                run["warmup"] = {
                    "isl": warmup_point.isl, "osl": warmup_point.osl, "num_requests": warmup_requests,
                    "status": "failed" if warmup_returncode else "succeeded",
                    "stdout": warmup_stdout, "stderr": warmup_stderr,
                }
                _save(run)
                if warmup_returncode:
                    raise RuntimeError(f"warm-up run failed: {warmup_stderr or warmup_stdout or 'llmdbenchmark failed'}")

            matrix_results: list[dict] = run.setdefault("matrix_results", [])
            for index, raw_point in enumerate(matrix_points):
                point = WorkloadMatrixPoint(**raw_point)
                point_workspace = output / f"matrix-{index}"
                point_workspace.mkdir(parents=True, exist_ok=True)
                workload_path = point_workspace / "workload.yaml"
                workload_path.write_text(
                    _matrix_workload_yaml(point, stages, model_name, endpoint_url), encoding="utf-8",
                )
                point_returncode, point_stdout, point_stderr = await _run_workload(point_workspace, workload_path)
                point_result = {
                    "isl": point.isl,
                    "osl": point.osl,
                    "stdout": point_stdout,
                    "stderr": point_stderr,
                }
                if point_returncode:
                    point_result["status"] = "failed"
                    matrix_results.append(point_result)
                    run["matrix_results"] = matrix_results
                    raise RuntimeError(
                        f"matrix point isl={point.isl} osl={point.osl} failed: "
                        f"{point_result['stderr'] or point_result['stdout'] or 'llmdbenchmark failed'}"
                    )
                point_result.update(
                    status="succeeded",
                    metrics=_metric_summary(point_workspace),
                    stage_metrics=[
                        {
                            "concurrency": stage.concurrency,
                            "num_requests": stage.num_requests,
                            "metrics": _stage_metric_summary(point_workspace, stage_index),
                        }
                        for stage_index, stage in enumerate(stages)
                    ],
                )
                matrix_results.append(point_result)
                run["matrix_results"] = matrix_results
                _save(run)
            run["command"] = [
                "llmdbenchmark", "--spec", run["specification_file"], "run", "--endpoint-url", "<deployment-endpoint>",
                "--model", model_name, "--namespace", execution.namespace or "default", "--harness", run["harness"],
                "--workload-file-path", "<generated-per-matrix-point>",
            ]
            run["output"] = str(output)
            run.update(status="succeeded", finished_at=_now())
        elif run.get("shared_prefix"):
            # Open-loop, shared-system-prompt rate ramp: a single llmdbenchmark invocation
            # covers every rate stage (inference-perf's own `type: poisson` ramp internally),
            # with each stage's results read back individually afterwards (see
            # _stage_metric_summary). Guide-agnostic: drives whatever endpoint this run's
            # deployment execution resolved to, regardless of which Guide/provider produced it.
            spec = SharedPrefixWorkloadSpec(**run["shared_prefix"])
            model_name = _execution_model(execution)
            workload_path = output / "workload.yaml"
            workload_path.write_text(
                _shared_prefix_workload_yaml(spec, model_name, endpoint_url), encoding="utf-8",
            )
            command = _base_command(output) + ["--workload-file-path", str(workload_path)]
            process = await asyncio.create_subprocess_exec(
                *command,
                cwd=str(benchmark_root),
                env=environment,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
            )
            stdout, stderr = await process.communicate()
            run["command"] = [
                "llmdbenchmark", "--spec", run["specification_file"], "run", "--endpoint-url", "<deployment-endpoint>",
                "--model", model_name, "--namespace", execution.namespace or "default", "--harness", run["harness"],
                "--workload-file-path", "<generated-shared-prefix-workload>",
            ]
            run["output"] = str(output)
            run["stdout"] = stdout.decode(errors="replace")[-12000:]
            run["stderr"] = stderr.decode(errors="replace")[-12000:]
            if process.returncode:
                raise RuntimeError(run["stderr"] or run["stdout"] or "llmdbenchmark failed")
            run["rate_stage_results"] = [
                {
                    "rate": stage.rate,
                    "duration": stage.duration,
                    "metrics": _stage_metric_summary(output, stage_index),
                }
                for stage_index, stage in enumerate(spec.stages)
            ]
            run.update(status="succeeded", metrics=_metric_summary(output), finished_at=_now())
        elif run.get("workload_yaml"):
            workload_path = output / "workload.yaml"
            workload_path.write_text(
                _inline_workload_yaml(run["workload_yaml"], _execution_model(execution), endpoint_url),
                encoding="utf-8",
            )
            command = _base_command(output) + ["--workload-file-path", str(workload_path)]
            process = await asyncio.create_subprocess_exec(
                *command,
                cwd=str(benchmark_root),
                env=environment,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
            )
            stdout, stderr = await process.communicate()
            run["command"] = [
                "llmdbenchmark", "--spec", run["specification_file"], "run",
                "--endpoint-url", "<deployment-endpoint>", "--model", _execution_model(execution),
                "--namespace", execution.namespace or "default", "--harness", run["harness"],
                "--workload-file-path", "<inline-workload.yaml>",
            ]
            run["output"] = str(output)
            run["stdout"] = stdout.decode(errors="replace")[-12000:]
            run["stderr"] = stderr.decode(errors="replace")[-12000:]
            if process.returncode:
                raise RuntimeError(run["stderr"] or run["stdout"] or "llmdbenchmark failed")
            run.update(status="succeeded", metrics=_metric_summary(output), finished_at=_now())
        else:
            command = _base_command(output) + ["--workload", run["workload"]]
            process = await asyncio.create_subprocess_exec(
                *command,
                cwd=str(benchmark_root),
                env=environment,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
            )
            stdout, stderr = await process.communicate()
            run["command"] = ["llmdbenchmark", "--spec", run["specification_file"], "run", "--endpoint-url", "<deployment-endpoint>", "--model", _execution_model(execution), "--namespace", execution.namespace or "default", "--harness", run["harness"], "--workload", run["workload"]]
            if accelerator_profile:
                run["command"].extend(["--set", f"accelerator.profile={accelerator_profile}"])
            run["command"].extend(["--set", f"storage.workloadPvc.storageClassName={storage_class}"])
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
        if monitoring_enabled and observability_started_at:
            observability_finished_at = run.get("finished_at") or _now()
            try:
                observability = await collect_benchmark_observability(
                    run["deployment_execution_id"],
                    observability_started_at,
                    observability_finished_at,
                )
                _attach_rate_stage_observability(run, observability)
                normalized_metrics = run.setdefault("metrics", {})
                normalized_metrics["observability"] = observability
                observability_summary = observability.get("summary") or {}
                observability_derived = observability.get("derived") or {}
                router_summary = observability.get("router") or {}
                def router_mean(key: str) -> Any:
                    return (router_summary.get(key) or {}).get("mean")
                def observed_mean(key: str) -> Any:
                    return (observability_summary.get(key) or {}).get("mean")
                derived_evidence = observability.get("evidence") or {}
                role_summary = observability_derived.get("role_summary") or {}
                prefill_role = role_summary.get("prefill") or {}
                decode_role = role_summary.get("decode") or {}
                prefill_pressure = (prefill_role.get("waiting_requests") or 0) + (prefill_role.get("running_requests") or 0) if prefill_role else None
                decode_pressure = (decode_role.get("waiting_requests") or 0) + (decode_role.get("running_requests") or 0) if decode_role else None
                balance_indicator = (
                    "prefill-bound" if prefill_pressure > decode_pressure
                    else "decode-bound" if decode_pressure > prefill_pressure
                    else "balanced"
                ) if isinstance(prefill_pressure, (int, float)) and isinstance(decode_pressure, (int, float)) else None
                mechanism_metrics = {
                    key: value for key, value in {
                        "prefix_cache_hit_rate": (observability_summary.get("prefix_cache_hit_percent") or {}).get("mean"),
                        "effective_prefix_hit_rate": next((value for value in (
                            observability_derived.get("avoided_prefill_ratio"),
                            (observability_summary.get("external_prefix_cache_hit_percent") or {}).get("mean"),
                            (observability_summary.get("prefix_cache_hit_percent") or {}).get("mean"),
                        ) if isinstance(value, (int, float))), None),
                        "hbm_hit_rate": observed_mean("prefix_cache_hit_percent"),
                        "lower_tier_hit_rate": observed_mean("external_prefix_cache_hit_percent"),
                        "miss_rate": next((100 - value for value in (
                            observability_derived.get("avoided_prefill_ratio"),
                            observed_mean("external_prefix_cache_hit_percent"),
                            observed_mean("prefix_cache_hit_percent"),
                        ) if isinstance(value, (int, float))), None),
                        "effective_cached_prompt_fraction": observability_derived.get("avoided_prefill_ratio"),
                        "cached_prompt_fraction": observability_derived.get("avoided_prefill_ratio"),
                        "prefill_recomputation_avoided": observability_derived.get("avoided_prefill_ratio"),
                        "recomputed_prompt_tokens": observability_derived.get("recomputed_prefill_tokens"),
                        "recomputed_prefill_tokens": observability_derived.get("recomputed_prefill_tokens"),
                        "pd_decision_ratio": observability_derived.get("pd_decision_ratio"),
                        "kv_transfer_success_rate": observability_derived.get("kv_transfer_success_rate"),
                        "kv_transfer_failure_rate": observed_mean("nixl_failed_transfer_rate_rps"),
                        "kv_transfer_success_failure": {
                            key: value for key, value in {
                                "success_rate_percent": observability_derived.get("kv_transfer_success_rate"),
                                "failed_transfers_per_second": observed_mean("nixl_failed_transfer_rate_rps"),
                                "failed_notifications_per_second": observed_mean("nixl_failed_notification_rate_rps"),
                            }.items() if isinstance(value, (int, float))
                        },
                        "kv_transfer_timeout_errors": observed_mean("nixl_expired_request_rate_rps"),
                        "kv_handoff_status": "active · successful transfers observed" if isinstance(observed_mean("nixl_transfer_rate_rps"), (int, float)) and observed_mean("nixl_transfer_rate_rps") > 0 else None,
                        "transfer_latency_p50_p95_p99": {
                            key: value for key, value in {
                                "p50_ms": observed_mean("nixl_transfer_latency_p50_ms"),
                                "p95_ms": observed_mean("nixl_transfer_latency_p95_ms"),
                                "p99_ms": observed_mean("nixl_transfer_latency_p99_ms"),
                            }.items() if isinstance(value, (int, float))
                        },
                        "transfer_bandwidth": observed_mean("nixl_transfer_bytes_per_second"),
                        "prefill_endpoint_distribution": observability_derived.get("prefill_endpoint_distribution"),
                        "decode_endpoint_distribution": observability_derived.get("decode_endpoint_distribution"),
                        "index_admissions": router_mean("index_admissions_per_second"),
                        "index_evictions": router_mean("index_evictions_per_second"),
                        "index_lookups": router_mean("index_lookups_per_second"),
                        "matched_blocks_lookup": observability_derived.get("matched_blocks_per_lookup"),
                        "index_lookup_latency": router_mean("index_lookup_latency_p95_ms"),
                        "index_entry_count": router_mean("index_entry_count"),
                        "kv_event_rate": router_mean("kv_event_rate_rps"),
                        "kv_event_errors": router_mean("kv_event_error_rate_rps"),
                        "kv_event_subscriber_coverage": observability_derived.get("kv_event_subscriber_coverage"),
                        "active_subscribers": router_mean("active_subscribers"),
                        "subscriber_recovery": router_mean("subscriber_reconnect_rate_rps"),
                        "precise_index_health": (
                            "healthy · lookup activity observed"
                            if isinstance(router_mean("index_lookups_per_second"), (int, float))
                            and router_mean("index_lookups_per_second") > 0
                            and not (isinstance(router_mean("kv_event_error_rate_rps"), (int, float)) and router_mean("kv_event_error_rate_rps") > 0)
                            else None
                        ),
                        "offloaded_bytes": observability_derived.get("offloaded_bytes"),
                        "restored_bytes": observability_derived.get("restored_bytes"),
                        "offload_bandwidth": observed_mean("kv_offload_bytes_per_second"),
                        "restore_bandwidth": observed_mean("kv_restore_bytes_per_second"),
                        "hbm_cache_utilization": observed_mean("gpu_cache_usage_percent") or observed_mean("kv_cache_usage_percent"),
                        "cpu_cache_utilization": observed_mean("cpu_cache_usage_percent"),
                        "epp_scheduler_latency": router_mean("scheduler_latency_p95_ms"),
                        "plugin_latency": router_mean("plugin_latency_p95_ms"),
                    }.items() if value not in (None, [], {})
                }
                system_metrics = {
                    key: value for key, value in {
                        "per_pod_requests_s": observability.get("per_pod"),
                        "per_pod_output_tokens_s": observability.get("per_pod"),
                        "in_flight_tokens": observability.get("per_endpoint"),
                        "recomputed_tokens_s": observability_derived.get("recomputed_token_rate_tps"),
                        "prefill_accelerator_utilization": prefill_role.get("gpu_utilization_percent"),
                        "prefill_running_requests": prefill_role.get("running_requests"),
                        "prefill_queue": prefill_role.get("waiting_requests"),
                        "prefill_pressure": prefill_pressure,
                        "decode_accelerator_utilization": decode_role.get("gpu_utilization_percent"),
                        "decode_active_requests": decode_role.get("running_requests"),
                        "decode_kv_utilization": decode_role.get("kv_cache_usage_percent"),
                        "decode_pressure": decode_pressure,
                        "pd_balance_gap": abs(prefill_pressure - decode_pressure) if isinstance(prefill_pressure, (int, float)) and isinstance(decode_pressure, (int, float)) else None,
                        "prefill_bound_decode_bound_indicator": balance_indicator,
                        "accelerator_utilization": observed_mean("gpu_utilization_percent"),
                        "hbm_usage": observed_mean("gpu_memory_usage_bytes") or observed_mean("gpu_framebuffer_used_bytes"),
                        "cpu_memory_usage": observed_mean("cpu_memory_usage_bytes"),
                        "cpu_cache_usage": observed_mean("cpu_cache_usage_percent"),
                        "cpu_utilization": observability.get("per_pod"),
                        "transfer_bandwidth": observed_mean("nixl_transfer_bytes_per_second"),
                        "filesystem_read_write_latency": observability.get("per_pod"),
                        "queue_depth": observed_mean("queue_depth"),
                        "restore_traffic": observed_mean("kv_restore_bytes_per_second"),
                    }.items() if value not in (None, [], {})
                }
                normalized_metrics.update({
                    key: value for key, value in {
                        "prefix_cache_hit_rate": (observability_summary.get("prefix_cache_hit_percent") or {}).get("mean"),
                        "token_load_cv": observability_derived.get("token_load_cv"),
                        "request_destination_distribution": observability_derived.get("request_destination_distribution"),
                        "avoided_prefill_ratio": observability_derived.get("avoided_prefill_ratio"),
                        "recomputed_prefill_tokens": observability_derived.get("recomputed_prefill_tokens"),
                        "per_pod": observability.get("per_pod"),
                        "per_endpoint": observability.get("per_endpoint"),
                        "routing_evidence": {
                            "router": observability.get("router") or {},
                            "availability": observability.get("availability") or {},
                            "metric_sources": observability.get("metric_sources") or {},
                        },
                        "evidence_contract": derived_evidence,
                        "mechanism_metrics": mechanism_metrics,
                        "system_metrics": system_metrics,
                    }.items() if value not in (None, [], {})
                })
                run["monitoring"] = {
                    **run.get("monitoring", {}),
                    "status": observability["status"],
                    "window": observability["window"],
                    "message": observability.get("reason"),
                }
            except Exception as monitoring_error:
                run["monitoring"] = {
                    **run.get("monitoring", {}),
                    "status": "unavailable",
                    "message": str(monitoring_error),
                }
        elif run.get("monitoring"):
            run.setdefault("metrics", {}).setdefault(
                "observability",
                {
                    "status": "unavailable",
                    "reason": run["monitoring"].get("message"),
                    "series": [],
                    "summary": {},
                },
            )
        if benchmark_namespace and environment:
            await _cleanup_benchmark_storage(benchmark_namespace, benchmark_volume, environment)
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
                        benchmark_source=workflow.get("benchmark_source"),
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
            benchmark_runtime = _cluster_benchmark_runtime(session_id)
        else:
            raise ValueError("benchmark requires an explicit active cluster session")
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    run = {
        "kind": "benchmark", "id": str(uuid4()), "status": "queued", "created_at": _now(),
        **request.model_dump(), "cluster_session_id": session_id,
        # The request's repository/revision is retained as user intent for
        # compatibility, but execution always uses the cluster-owned checkout.
        "benchmark_runtime": benchmark_runtime,
    }
    _save(run)
    _tasks[run["id"]] = asyncio.create_task(_execute(run["id"]))
    return run


@router.post("/workflow-runs", status_code=202)
async def create_workflow_run(request: EvaluateWorkflowRequest) -> dict:
    try:
        deployment_runtime_overrides(request.cluster_session_id)
        benchmark_runtime = _cluster_benchmark_runtime(request.cluster_session_id)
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
        "benchmark_runtime": benchmark_runtime,
    }
    _save(workflow)
    _workflow_tasks[workflow["id"]] = asyncio.create_task(_execute_workflow(workflow["id"]))
    return workflow


@router.post("/evaluations", status_code=202)
async def create_evaluation(request: EvaluationCreateRequest) -> dict:
    try:
        deployment_runtime_overrides(request.cluster_session_id)
        cluster_deployment_source(require_active_session(request.cluster_session_id))
        benchmark_runtime = _cluster_benchmark_runtime(request.cluster_session_id)
        artifacts = {}
        for plan in request.benchmark_plans:
            artifact_id = plan.configuration_artifact_id
            artifact = get_configuration_artifact(artifact_id)
            if artifact is None:
                raise ValueError(f"configuration artifact is not available for benchmark plan {plan.id}")
            _validate_evaluation_capacity(artifact.deployable_configuration)
            if "kubernetes-service" in plan.baseline_types and not provider_supports(
                artifact.deployable_configuration.provider_ref, "supports_kubernetes_service_baseline"
            ):
                raise ValueError(
                    f"kubernetes-service baseline is not supported for {artifact.deployable_configuration.provider_ref} configurations"
                )
            artifacts[artifact_id] = artifact
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    workflow = {
        "kind": "workflow",
        "id": str(uuid4()),
        "name": request.name,
        "status": "queued",
        "created_at": _now(),
        "cluster_session_id": request.cluster_session_id,
        "benchmark_runtime": benchmark_runtime,
        "runtime": request.runtime.model_dump(mode="json"),
        "configuration_artifacts": {
            artifact_id: artifact.deployable_configuration.checksum
            for artifact_id, artifact in artifacts.items()
        },
        "benchmark_plans": [plan.model_dump(mode="json") for plan in request.benchmark_plans],
        "compare_configurations": request.compare_configurations,
        "cases": _evaluation_cases(request, artifacts),
        "report": None,
    }
    for case in workflow["cases"]:
        if case["kind"] != "baseline":
            continue
        if case.get("baseline_type") == "kubernetes-service":
            # Reuses its sibling Guide case's own deployment execution instead of
            # provisioning a second stack -- see _execute_shared_pods_baseline_case.
            continue
        source_plan = next(
            plan for plan in request.benchmark_plans
            if plan.id == case.get("benchmark_plan_id") or plan.id in case["workload_ids"]
        )
        source_artifact_id = source_plan.configuration_artifact_id
        source_artifact = artifacts[source_artifact_id]
        baseline = _baseline_configuration(
            source_artifact.deployable_configuration,
            case.get("baseline_type", "direct-vllm"),
            case["workload_ids"],
            source_artifact_id,
            case.get("baseline_parameters"),
        )
        case["deployment_configuration"] = baseline.model_dump(mode="json")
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
    try:
        _rebind_retry_session(workflow)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=f"Evaluation cannot be retried: {error}") from error
    # A failed same-pod baseline can only resume without rerunning its candidate when that
    # candidate's execution was explicitly preserved and is still Ready. Otherwise reset both
    # cases so retry recreates the pods, reruns the routed candidate, then performs the genuine
    # Kubernetes Service round-robin comparison on that new identical execution.
    for baseline in (
        item for item in workflow["cases"]
        if item.get("baseline_type") == "kubernetes-service" and item.get("status") != "succeeded"
    ):
        guide = next(
            (item for item in workflow["cases"] if item["id"] == baseline.get("dependent_guide_case_id")),
            None,
        )
        execution = _store.get_execution(guide.get("execution_id")) if guide and guide.get("execution_id") else None
        if execution is None or execution.status != DeploymentStatus.READY:
            if guide:
                guide.update(
                    status="queued", error=None, deployment_run_id=None, evaluation_run_id=None,
                    deployment_case_id=None, execution_id=None, namespace=None, endpoint=None,
                )
    for case in workflow["cases"]:
        if case["status"] == "succeeded":
            continue
        if case["kind"] == "baseline" and case.get("baseline_type") == "kubernetes-service":
            # Reuses its sibling Guide case's deployment execution -- nothing to resolve here;
            # _execute_shared_pods_baseline_case re-derives it fresh on the next run.
            case.update(
                status="queued", error=None, evaluation_run_id=None,
                execution_id=None, namespace=None, endpoint=None,
            )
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
            try:
                _case_configuration(workflow, case)
            except ValueError as error:
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Case {case['id']} cannot be retried: {error}. "
                        "Publish the intended configuration again and create a new evaluation; "
                        "the historical run has not been changed."
                    ),
                ) from error
            case.update(
                status="queued", error=None, deployment_run_id=None, evaluation_run_id=None,
                deployment_case_id=None, execution_id=None, namespace=None, endpoint=None,
            )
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
    deployment_run_id = active.get("deployment_run_id") if active else None
    if active and active.get("baseline_type") == "kubernetes-service":
        guide = next(
            (item for item in workflow.get("cases", []) if item["id"] == active.get("dependent_guide_case_id")),
            None,
        )
        deployment_run_id = guide.get("deployment_run_id") if guide else None
    if deployment_run_id:
        deployment_run_manager.worker_for_run(deployment_run_id).request_cancel(deployment_run_id)
    task.cancel()
    return {"id": workflow_id, "status": "cancelling"}


@router.delete("/workflow-runs/{workflow_id}", status_code=204)
async def delete_workflow_run(workflow_id: str) -> None:
    workflow = _get("workflow", workflow_id)
    if workflow is None:
        raise HTTPException(status_code=404, detail="evaluate workflow run not found")
    if workflow.get("status") not in {"succeeded", "failed", "cancelled"}:
        raise HTTPException(status_code=409, detail="active evaluation must be cancelled before deletion")
    deployment_run_ids = {
        deployment_run_id
        for deployment_run_id in [
            workflow.get("deployment_run_id"),
            *(case.get("deployment_run_id") for case in workflow.get("cases", [])),
        ]
        if deployment_run_id
    }
    for deployment_run_id in deployment_run_ids:
        if _store.get_run(deployment_run_id) is None:
            continue
        try:
            await deployment_run_manager.worker_for_run(deployment_run_id).delete_run(deployment_run_id)
        except ValueError as error:
            raise HTTPException(
                status_code=409,
                detail=f"deployment {deployment_run_id} could not be deleted: {error}",
            ) from error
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


@router.get("/runs")
async def list_runs() -> dict:
    return {"items": sorted(_records("benchmark"), key=lambda run: run["created_at"], reverse=True)}


@router.delete("/runs/{run_id}", status_code=204)
async def delete_benchmark_run(run_id: str) -> None:
    try:
        run = _get("benchmark", run_id)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    if run is None:
        raise HTTPException(status_code=404, detail="evaluate run not found")
    if run.get("status") not in {"succeeded", "failed", "cancelled"}:
        raise HTTPException(status_code=409, detail="active benchmark must be cancelled before deletion")
    shutil.rmtree((_results_root / _identifier(run_id)).resolve(), ignore_errors=True)
    _path("benchmark", run_id).unlink(missing_ok=True)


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
    records = sorted(_records("workflow"), key=lambda run: run["created_at"], reverse=True)
    items = []
    for workflow in records:
        response = dict(workflow)
        if "cases" in workflow:
            response["cases"] = [
                {**case, "configuration": _configuration_facts(case)}
                for case in workflow["cases"]
            ]
        items.append(response)
    return {"items": items}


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
        workflow_terminal = workflow.get("status") in {"succeeded", "failed", "cancelled"}
        metrics_changed = False
        for case in workflow["cases"]:
            metrics_changed = _backfill_metric_summary(case) or metrics_changed
            metrics_changed = _apply_capacity_metrics(case) or metrics_changed
            metrics_changed = _apply_guide_mechanism_metrics(case) or metrics_changed
            metrics_changed = _apply_diagnosis(case) or metrics_changed
        if metrics_changed or _comparison_report_needs_refresh(workflow.get("report")):
            workflow["report"] = _comparison_report(workflow)
            _save(workflow)
        if not workflow_terminal and _restore_deployment_links(workflow):
            _save(workflow)
        for evaluation_case in workflow["cases"] if not workflow_terminal else []:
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
            response_case = dict(evaluation_case)
            if "spec" not in evaluation_case:
                response_case["configuration"] = _configuration_facts(evaluation_case)
            deployment = _store.get_run(evaluation_case["deployment_run_id"]) if evaluation_case.get("deployment_run_id") else None
            deployment_warning = None
            if evaluation_case.get("deployment_run_id") and deployment is None:
                deployment_warning = "The linked deployment record is no longer available; the recorded evaluation result is unchanged."
            deployment_cases = []
            if deployment:
                for case in deployment.cases:
                    execution = _store.get_execution(case.execution_id) if case.execution_id else None
                    resource_snapshot = await _kubernetes_resource_snapshot(
                        workflow.get("cluster_session_id"), execution.namespace if execution else None,
                    )
                    resource_snapshot = resource_snapshot or evaluation_case.get("resource_snapshot")
                    deployment_cases.append({
                        "id": case.id, "status": case.status, "guide": case.provider_ref, "attempt": case.attempt,
                        "failure": case.failure, "execution_id": case.execution_id,
                        "namespace": execution.namespace if execution else None,
                        "endpoint": execution.endpoint.url if execution and execution.endpoint else None,
                        "execution_status": execution.status if execution else None,
                        "diagnostics": execution.diagnostics if execution else None,
                        "resource_snapshot": resource_snapshot,
                    })
            benchmark = _get("benchmark", evaluation_case["evaluation_run_id"]) if evaluation_case.get("evaluation_run_id") else None
            case_details.append({
                "case": response_case,
                "deployment": deployment,
                "deployment_cases": deployment_cases,
                "deployment_warning": deployment_warning,
                "evaluation": benchmark,
            })
        return {"workflow": workflow, "cases": case_details, "report": workflow.get("report")}
    deployment = _store.get_run(workflow["deployment_run_id"])
    deployment_cases = []
    if deployment is not None:
        for case in deployment.cases:
            execution = _store.get_execution(case.execution_id) if case.execution_id else None
            resource_snapshot = await _kubernetes_resource_snapshot(
                workflow.get("cluster_session_id"), execution.namespace if execution else None,
            )
            resource_snapshot = resource_snapshot or workflow.get("resource_snapshot")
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
                "resource_snapshot": resource_snapshot,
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
