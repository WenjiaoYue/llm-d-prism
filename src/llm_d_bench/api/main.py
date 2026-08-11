"""ASGI entry point for the sandbox-owned control plane."""

import os
from pathlib import Path

from llm_d_bench.api import create_app
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.runtime_composition import (
    build_deployment_executor_from_environment,
    build_namespace_reclaimer_from_environment,
    build_runtime_from_environment,
)
from llm_d_bench.services.workload_catalog import WorkloadCatalog


def _create_default_app():
    run_store = JsonRunStore(
        base_dir=os.environ.get("LLM_D_BENCH_RUN_STORE_DIR", ".llm_d_bench/run_store")
    )
    profile_root = Path(
        os.environ.get(
            "LLM_D_BENCH_INFERENCE_PERF_PROFILE_ROOT",
            "/root/wenxin/llm-d-benchmark/workload/profiles/inference-perf",
        )
    )
    workload_catalog = WorkloadCatalog.from_inference_perf_profiles(profile_root)
    composed = build_runtime_from_environment()
    if composed is None:
        return create_app(run_store=run_store, workload_catalog=workload_catalog)
    suite_runtime, guide_catalog = composed
    deploy_executor = build_deployment_executor_from_environment(guide_catalog)
    namespace_reclaimer = build_namespace_reclaimer_from_environment()
    return create_app(
        run_store=run_store,
        evaluate_executor=deploy_executor,
        suite_runtime=None if deploy_executor is not None else suite_runtime,
        guide_catalog=guide_catalog,
        workload_catalog=workload_catalog,
        namespace_reclaimer=namespace_reclaimer,
    )


app = _create_default_app()
