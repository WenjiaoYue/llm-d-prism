"""FastAPI app factory for llm_d_bench control plane."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager

from fastapi import FastAPI

from llm_d_bench.api.middleware import RequestIdMiddleware
from llm_d_bench.api.openapi_tags import API_DESCRIPTION, API_TITLE, API_VERSION, OPENAPI_TAGS
from llm_d_bench.api.problem_details import install_problem_details_handler
from llm_d_bench.api.routers import (
    clusters,
    deployments,
    evaluate,
    pd_search,
    runs,
    system,
    workloads,
)
from llm_d_bench.core.run_models import RunStatus
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.evaluate_executor import OptimalBenchSuiteCoreExecutor, RunCaseExecutor
from llm_d_bench.services.evaluate_worker import EvaluateRunWorker
from llm_d_bench.services.guide_catalog import GuideCatalog
from llm_d_bench.services.optimalbench_suite_core import OptimalBenchSuiteCore
from llm_d_bench.services.pd_search_service import PDSearchService
from llm_d_bench.services.prism_publication import PrismHttpClient, PrismResultClient, ResultPublicationService
from llm_d_bench.services.suite_runtime import SuiteRuntime
from llm_d_bench.services.workload_catalog import WorkloadCatalog


@asynccontextmanager
async def _evaluate_run_lifespan(app: FastAPI):
    store = app.state.run_store
    interrupted_guide_ids = {
        case.guide_id
        for run in store.list_runs(limit=10_000)
        if run.status in {RunStatus.RUNNING, RunStatus.CANCELLING}
        for case in run.cases
        if case.status == RunStatus.RUNNING
    }
    store.recover_incomplete_runs()
    reclaimer = app.state.namespace_reclaimer
    if reclaimer is not None and interrupted_guide_ids:
        await reclaimer(interrupted_guide_ids)
    worker = app.state.evaluate_worker
    if worker is not None:
        for run in store.list_runs(limit=10_000, status=RunStatus.QUEUED):
            asyncio.create_task(worker.execute_run(run.id))
    yield


def create_app(
    run_store: JsonRunStore | None = None,
    evaluate_executor: RunCaseExecutor | None = None,
    optimalbench_suite_core: OptimalBenchSuiteCore | None = None,
    suite_runtime: SuiteRuntime | None = None,
    pd_search_service: PDSearchService | None = None,
    guide_catalog: GuideCatalog | None = None,
    workload_catalog: WorkloadCatalog | None = None,
    prism_result_client: PrismResultClient | None = None,
    namespace_reclaimer: Callable[[set[str]], Awaitable[None]] | None = None,
) -> FastAPI:
    app = FastAPI(
        title=API_TITLE,
        version=API_VERSION,
        description=API_DESCRIPTION,
        openapi_tags=OPENAPI_TAGS,
        lifespan=_evaluate_run_lifespan,
    )
    app.add_middleware(RequestIdMiddleware)
    install_problem_details_handler(app)

    store = run_store or JsonRunStore()
    app.state.run_store = store
    app.state.namespace_reclaimer = namespace_reclaimer
    app.state.pd_search_service = pd_search_service or PDSearchService()
    app.state.guide_catalog = guide_catalog or GuideCatalog()
    app.state.workload_catalog = workload_catalog or WorkloadCatalog()
    if prism_result_client is None and any(
        os.environ.get(name)
        for name in ("LLM_D_BENCH_PRISM_URL", "LLM_D_BENCH_PRISM_SERVICE_TOKEN", "LLM_D_BENCH_PRISM_TIMEOUT_SECONDS")
    ):
        prism_result_client = PrismHttpClient.from_environment()
    app.state.result_publication_service = (
        ResultPublicationService(store, prism_result_client) if prism_result_client is not None else None
    )
    if sum(value is not None for value in (evaluate_executor, optimalbench_suite_core, suite_runtime)) > 1:
        raise ValueError("provide only one of evaluate_executor, optimalbench_suite_core, or suite_runtime")
    executor = evaluate_executor
    if optimalbench_suite_core is not None:
        executor = OptimalBenchSuiteCoreExecutor.from_extracted_core(optimalbench_suite_core)
    if suite_runtime is not None:
        executor = OptimalBenchSuiteCoreExecutor.from_extracted_core(suite_runtime.build_core())
    app.state.evaluate_worker = EvaluateRunWorker(store, executor) if executor is not None else None

    app.include_router(clusters.router)
    app.include_router(pd_search.router)
    app.include_router(deployments.router)
    app.include_router(runs.router)
    app.include_router(evaluate.router)
    app.include_router(workloads.router)
    app.include_router(system.router)

    return app
