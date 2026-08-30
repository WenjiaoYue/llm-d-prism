"""FastAPI routes for deployment profiling."""

from __future__ import annotations

import logging

from fastapi import APIRouter, HTTPException, Query

from llm_d_bench.deploy.monitoring import DeploymentMonitoringError

from .models import FlowMapResponse
from .service import build_flow_map

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/monitoring/profiling", tags=["deployment-profiling"])


@router.get("/flow-map", response_model=FlowMapResponse)
async def flow_map(
    run_id: str = Query(max_length=128),
    case_id: str = Query(max_length=128),
    cluster_id: str | None = Query(default=None, max_length=64),
) -> FlowMapResponse:
    try:
        return await build_flow_map(cluster_id, run_id, case_id)
    except DeploymentMonitoringError as error:
        raise HTTPException(
            status_code=error.status_code,
            detail={"code": error.code, "message": error.message},
        ) from error
    except Exception as error:
        logger.exception("Unable to build deployment flow map")
        raise HTTPException(
            status_code=502,
            detail={"code": "FLOW_MAP_FAILED", "message": str(error), "retryable": True},
        ) from error
