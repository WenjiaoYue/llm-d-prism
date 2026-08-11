#!/usr/bin/env python3
"""Run one controlled XPU Evaluate case through the deploy-module feature flag."""

from __future__ import annotations

import asyncio
import json
import os
from uuid import uuid4

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunType, stable_hash
from llm_d_bench.services.runtime_composition import build_deployment_executor_from_environment, build_runtime_from_environment


def _require_environment() -> dict[str, str]:
    values = dict(os.environ)
    required = (
        "LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED",
        "LLM_D_BENCH_DEPLOY_MODULE_RUNTIME",
        "LLM_D_BENCH_GUIDE_MANIFEST_ROOT",
        "LLM_D_BENCH_GUIDE_REGISTRY_FILE",
        "LLM_D_BENCH_HELM_PATH",
        "LLM_D_BENCH_KUBECTL_PATH",
        "LLM_D_BENCH_LLMD_BENCHMARK_ROOT",
        "LLM_D_BENCH_LLMD_BENCHMARK_VERSION",
        "LLM_D_BENCH_NAMESPACE_PREFIX",
    )
    missing = [name for name in required if not values.get(name)]
    if missing:
        raise RuntimeError(f"missing required environment: {', '.join(missing)}")
    if values["LLM_D_BENCH_DEPLOY_MODULE_RUNTIME"].lower() not in {"1", "true", "yes"}:
        raise RuntimeError("LLM_D_BENCH_DEPLOY_MODULE_RUNTIME must be enabled")
    return values


def _request_models() -> tuple[Run, RunCase, str]:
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
        id=f"deploy-runtime-validation-{uuid4().hex[:8]}",
        guide_ref="optimized-baseline-xpu-e2e",
        guide_variant="xpu-direct-model",
        model_id="Qwen/Qwen3-0.6B",
        deployment_config=configuration,
    )
    workload = {"workload_id": "sanity_random", "profile_file": "sanity_random.yaml", "qps": 1}
    run = Run(
        type=RunType.SUITE,
        input_spec={"name": "deploy-module-runtime-local-validation"},
        input_hash=stable_hash({"configuration": configuration, "workload": workload}),
        provenance={"validation": "deploy-module-runtime-local"},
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
    return run, case, guide.id


async def main() -> None:
    environ = _require_environment()
    composed = build_runtime_from_environment(environ)
    if composed is None:
        raise RuntimeError("Evaluate runtime is not enabled")
    _runtime, catalog = composed
    executor = build_deployment_executor_from_environment(catalog, environ)
    if executor is None:
        raise RuntimeError("deploy module runtime executor was not composed")
    run, case, guide_id = _request_models()
    result = await executor.execute(run, case)
    print(
        json.dumps(
            {
                "run_id": run.id,
                "run_case_id": case.id,
                "namespace": f"{environ['LLM_D_BENCH_NAMESPACE_PREFIX']}{guide_id}",
                "measurement_kind": result.measurement_kind,
                "metrics": result.metrics,
                "artifact_refs": result.artifact_refs,
                "evidence_refs": result.evidence_refs,
                "diagnostics": result.quality.get("kubernetes_diagnostics"),
            },
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    asyncio.run(main())