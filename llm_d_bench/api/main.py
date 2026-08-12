"""Minimal API application used by Prism's Simulation dashboard."""

from datetime import UTC, datetime

from fastapi import FastAPI

from llm_d_bench.cluster.router import router as cluster_router
from llm_d_bench.simulation import router as simulation_router

app = FastAPI(
    title="llm-d-prism Simulation API",
    description="Trace replay and benchmark backend for Prism",
    version="0.1.0",
    docs_url="/api/simulation/docs",
    redoc_url="/api/simulation/redoc",
    openapi_url="/api/simulation/openapi.json",
)
app.include_router(simulation_router)
app.include_router(cluster_router)


@app.get("/api/health", tags=["system"])
@app.get("/api/simulation/health", include_in_schema=False)
async def health() -> dict[str, str]:
    return {
        "status": "healthy",
        "timestamp": datetime.now(UTC).isoformat(),
    }
