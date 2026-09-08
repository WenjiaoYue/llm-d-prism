"""FastAPI routes for installing the Intel GPU DRA driver / device plugin."""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from .errors import GpuDriverError
from .models import (
    GpuAccessMode,
    GpuDriverInstallRequest,
    GpuDriverInstallResponse,
    GpuDriverStatusResponse,
)
from .service import get_status, install

router = APIRouter(prefix="/api/v1/monitoring/gpu-driver", tags=["gpu-driver"])


def _http_error(error: GpuDriverError) -> HTTPException:
    return HTTPException(status_code=error.status_code, detail=error.message)


@router.get("/status", response_model=GpuDriverStatusResponse)
async def read_status(
    access_mode: GpuAccessMode = Query(default="dra"),
    cluster_id: str | None = Query(default=None, max_length=64),
) -> GpuDriverStatusResponse:
    try:
        return await get_status(access_mode, cluster_id=cluster_id)
    except GpuDriverError as error:
        raise _http_error(error) from error


@router.post("/install", response_model=GpuDriverInstallResponse, status_code=202)
async def create_install(
    payload: GpuDriverInstallRequest,
    cluster_id: str | None = Query(default=None, max_length=64),
) -> GpuDriverInstallResponse:
    try:
        return await install(payload.access_mode, cluster_id=cluster_id)
    except GpuDriverError as error:
        raise _http_error(error) from error
