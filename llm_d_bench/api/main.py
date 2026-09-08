# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""Minimal API application for Prism backend workflows."""

from datetime import UTC, datetime

from fastapi import FastAPI
from fastapi.responses import JSONResponse

from llm_d_bench.aic import router as aic_router
from llm_d_bench.api.problems import install_problem_handlers
from llm_d_bench.cluster.errors import ClusterOverviewError
from llm_d_bench.cluster.router import legacy_router, router as cluster_management_router
from llm_d_bench.utils.kubernetes import router as cluster_router
from llm_d_bench.configuration import router as configuration_router
from llm_d_bench.deploy.router import router as deploy_router
from llm_d_bench.evaluate import router as evaluate_router
from llm_d_bench.monitoring.accelerator import router as accelerator_router
from llm_d_bench.monitoring.cluster_stack import router as cluster_monitoring_stack_router
from llm_d_bench.monitoring.deployment import router as deployment_monitoring_router
from llm_d_bench.monitoring.gpu_driver import router as gpu_driver_router
from llm_d_bench.model_cache.router import router as model_cache_router
from llm_d_bench.monitoring.profiling import router as profiling_router
from llm_d_bench.simulation import router as simulation_router
from llm_d_bench.storage.router import router as storage_router

app = FastAPI(
    title="llm-d-prism API",
    description="Simulation and configuration backend for Prism",
    version="1.0.0",
    docs_url="/api/simulation/docs",
    redoc_url="/api/simulation/redoc",
    openapi_url="/api/simulation/openapi.json",
)
install_problem_handlers(app)


@app.exception_handler(ClusterOverviewError)
async def cluster_overview_problem(_request, error: ClusterOverviewError) -> JSONResponse:
    return JSONResponse(
        status_code=error.status_code,
        content=error.problem(),
        media_type="application/problem+json",
    )


app.include_router(simulation_router)
app.include_router(aic_router)
app.include_router(cluster_router)
app.include_router(cluster_management_router)
app.include_router(legacy_router)
app.include_router(configuration_router)
app.include_router(deploy_router)
app.include_router(evaluate_router)
app.include_router(cluster_monitoring_stack_router)
app.include_router(deployment_monitoring_router)
app.include_router(profiling_router)
app.include_router(accelerator_router)
app.include_router(gpu_driver_router)
app.include_router(storage_router)
app.include_router(model_cache_router)


@app.get("/api/health", tags=["system"])
@app.get("/api/simulation/health", include_in_schema=False)
@app.get("/healthz", include_in_schema=False)
async def health() -> dict[str, str]:
    return {
        "status": "healthy",
        "timestamp": datetime.now(UTC).isoformat(),
    }
