"""Versioned workload Catalog endpoints."""

from __future__ import annotations

from fastapi import APIRouter, Request

from llm_d_bench.api.problem_details import ProblemDetailsException
from llm_d_bench.services.workload_catalog import WorkloadCatalogError

router = APIRouter(prefix="/api/v1/workloads", tags=["workloads"])


@router.get("")
async def list_workloads(request: Request) -> dict[str, object]:
    return {"items": [definition.as_dict() for definition in request.app.state.workload_catalog.list_definitions()]}


@router.get("/{workload_id}/versions/{version}")
async def get_workload(workload_id: str, version: str, request: Request) -> dict[str, object]:
    try:
        return {"workload": request.app.state.workload_catalog.resolve(workload_id, version)}
    except WorkloadCatalogError as exc:
        raise ProblemDetailsException(
            status=404,
            title="workload not found",
            detail=str(exc),
            code="workload_not_found",
        ) from exc
