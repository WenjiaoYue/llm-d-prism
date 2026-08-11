#!/usr/bin/env python3
"""Create, validate, and clean up one deploy-service XPU deployment."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

from llm_d_bench.deploy import DeploymentKillRequest
from llm_d_bench.deploy.evaluate_adapter import deployment_create_request_from_run_case
from llm_d_bench.deploy.service import GuideAdapterDeploymentService
from llm_d_bench.services.runtime_composition import LocalLlmdBenchmarkScenarioClient, build_runtime_from_environment
from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunType, stable_hash


def _require_environment() -> dict[str, str]:
    required = (
        "LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED",
        "LLM_D_BENCH_GUIDE_MANIFEST_ROOT",
        "LLM_D_BENCH_GUIDE_REGISTRY_FILE",
        "LLM_D_BENCH_HELM_PATH",
        "LLM_D_BENCH_KUBECTL_PATH",
        "LLM_D_BENCH_LLMD_BENCHMARK_ROOT",
        "LLM_D_BENCH_LLMD_BENCHMARK_VERSION",
        "LLM_D_BENCH_NAMESPACE_PREFIX",
    )
    values = dict(os.environ)
    missing = [name for name in required if not values.get(name)]
    if missing:
        raise RuntimeError(f"missing required environment: {', '.join(missing)}")
    return values


def _request_models() -> tuple[Run, RunGuide, RunCase]:
    configuration = {
        "hardware_name": "H100",
        "accelerator_count": 1,
        "replicas": 1,
        "max_num_seqs": 256,
        "max_model_len": 8192,
        "inference_tool": "llm-d",
        "tensor_parallel_size": 1,
    }
    guide = RunGuide(
        guide_ref="optimized-baseline-xpu-e2e",
        guide_variant="xpu-direct-model",
        model_id="Qwen/Qwen3-0.6B",
        deployment_config=configuration,
    )
    workload = {"workload_id": "sanity_random", "qps": 1}
    run = Run(
        type=RunType.DEPLOYMENT_VALIDATION,
        input_spec={"name": "deploy-service-local-validation"},
        input_hash=stable_hash({"configuration": configuration}),
        provenance={"validation": "deploy-service-local"},
        guides=[guide],
        workloads=[
            {
                "workload_id": "sanity_random",
                "workload_ordinal": 0,
                "workload_snapshot": workload,
                "workload_snapshot_hash": stable_hash(workload),
            }
        ],
    )
    case = RunCase(
        run_id=run.id,
        guide_id=guide.id,
        workload_id="sanity_random",
        workload_ordinal=0,
        workload_snapshot=workload,
        workload_snapshot_hash=stable_hash(workload),
        input_hash=stable_hash({"run_id": run.id, "guide_id": guide.id}),
    )
    return run, guide, case


async def main() -> None:
    environ = _require_environment()
    composed = build_runtime_from_environment(environ)
    if composed is None:
        raise RuntimeError("Evaluate runtime is not enabled")
    _runtime, catalog = composed
    namespace_prefix = environ["LLM_D_BENCH_NAMESPACE_PREFIX"]
    namespace = f"{namespace_prefix}deploy-validation-{uuid4().hex[:8]}"
    service = GuideAdapterDeploymentService(catalog, lambda _request: namespace)
    run, guide, case = _request_models()
    request = deployment_create_request_from_run_case(run, guide, case)
    execution = await service.create(request)
    summary: dict[str, object] = {
        "execution_id": execution.execution_id,
        "namespace": execution.namespace,
        "status": execution.status.value,
        "endpoint": execution.endpoint.url if execution.endpoint else None,
        "evidence_refs": execution.evidence_refs,
    }
    try:
        if execution.status.value != "ready":
            raise RuntimeError(json.dumps(execution.model_dump(mode="json"), sort_keys=True))
        benchmark_root = Path(environ["LLM_D_BENCH_LLMD_BENCHMARK_ROOT"])
        client = LocalLlmdBenchmarkScenarioClient(
            benchmark_root,
            environ["LLM_D_BENCH_LLMD_BENCHMARK_VERSION"],
            int(environ.get("LLM_D_BENCH_BENCHMARK_TIMEOUT_SECONDS", "900")),
        )
        result = await client.run(
            endpoint_url=execution.endpoint.url,
            model_name=guide.model_id,
            benchmark_namespace=execution.namespace,
            scenario={"profile_file": "sanity_random.yaml"},
        )
        summary["validation"] = {
            "measurement_kind": result["measurement_kind"],
            "artifact_refs": result["artifact_refs"],
            "evidence_refs": result["evidence_refs"],
        }
        print(json.dumps(summary, sort_keys=True))
    finally:
        if execution.execution_id:
            killed = await service.kill(
                DeploymentKillRequest(
                    execution_id=execution.execution_id,
                    expected_namespace=execution.namespace,
                    reason="deploy local validation complete",
                ),
                execution,
            )
            print(
                json.dumps(
                    {
                        "cleanup_status": killed.status.value,
                        "namespace": killed.namespace,
                        "diagnostics": killed.diagnostics.model_dump(mode="json") if killed.diagnostics else None,
                    },
                    sort_keys=True,
                )
            )


if __name__ == "__main__":
    asyncio.run(main())