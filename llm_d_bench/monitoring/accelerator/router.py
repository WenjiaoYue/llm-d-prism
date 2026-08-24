"""FastAPI routes for accelerator observability management."""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query

from llm_d_bench.monitoring import port_forward

from .errors import AcceleratorError
from .models import (
    AcceleratorCapabilitiesResponse,
    AcceleratorInstallRequest,
    AcceleratorLinksResponse,
    AcceleratorOperationResponse,
    AcceleratorPreflightResponse,
    AcceleratorStatusResponse,
    GpuAccess,
)
from .service import (
    capabilities,
    get_links,
    get_operation,
    get_status,
    install,
    preflight,
    validate_namespace,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/monitoring/accelerators", tags=["accelerator-observability"])


def _http_error(error: AcceleratorError) -> HTTPException:
    return HTTPException(status_code=error.status_code, detail=error.detail())


@router.get("", response_model=AcceleratorCapabilitiesResponse)
async def list_accelerators() -> AcceleratorCapabilitiesResponse:
    return capabilities()


@router.get("/{accelerator}/status", response_model=AcceleratorStatusResponse)
async def status(
    accelerator: str,
    namespace: Annotated[str, Query(max_length=63)] = "intel-xpumd",
    access_mode: Annotated[GpuAccess | None, Query()] = None,
) -> AcceleratorStatusResponse:
    try:
        return await get_status(accelerator, validate_namespace(namespace), access_mode)
    except AcceleratorError as error:
        raise _http_error(error) from error
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to query accelerator observability")
        raise HTTPException(
            status_code=502,
            detail={"code": "ACCELERATOR_QUERY_FAILED", "message": str(error), "retryable": True},
        ) from error


@router.post("/{accelerator}/installations/preflight", response_model=AcceleratorPreflightResponse)
async def installation_preflight(
    accelerator: str, request: AcceleratorInstallRequest
) -> AcceleratorPreflightResponse:
    try:
        if request.accelerator != accelerator:
            raise AcceleratorError(
                "ACCELERATOR_MISMATCH",
                "Request accelerator does not match the path accelerator",
                status_code=422,
            )
        return await preflight(request)
    except AcceleratorError as error:
        raise _http_error(error) from error


@router.post("/{accelerator}/installations", response_model=AcceleratorOperationResponse, status_code=202)
async def create_installation(
    accelerator: str,
    request: AcceleratorInstallRequest,
    idempotency_key: str | None = Header(default=None, max_length=128),
) -> AcceleratorOperationResponse:
    try:
        if request.accelerator != accelerator:
            raise AcceleratorError(
                "ACCELERATOR_MISMATCH",
                "Request accelerator does not match the path accelerator",
                status_code=422,
            )
        return await install(request, idempotency_key=idempotency_key)
    except AcceleratorError as error:
        raise _http_error(error) from error


@router.get("/{accelerator}/operations/{operation_id}", response_model=AcceleratorOperationResponse)
async def operation(accelerator: str, operation_id: str) -> AcceleratorOperationResponse:
    del accelerator  # operations are keyed by operation_id; accelerator is validated for routing consistency
    try:
        return get_operation(operation_id)
    except AcceleratorError as error:
        raise _http_error(error) from error


@router.get("/{accelerator}/links", response_model=AcceleratorLinksResponse)
async def links(accelerator: str) -> AcceleratorLinksResponse:
    try:
        return await get_links(accelerator)
    except AcceleratorError as error:
        raise _http_error(error) from error
    except Exception as error:
        logger.exception("Unable to resolve accelerator observability links")
        raise HTTPException(
            status_code=502,
            detail={"code": "ACCELERATOR_QUERY_FAILED", "message": str(error), "retryable": True},
        ) from error


router.add_event_handler("shutdown", port_forward.shutdown)
