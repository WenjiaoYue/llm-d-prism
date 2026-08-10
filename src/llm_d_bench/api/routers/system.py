"""Control-plane discovery endpoints used by the Prism BFF."""

from __future__ import annotations

from fastapi import APIRouter

from llm_d_bench.api.openapi_tags import API_VERSION

router = APIRouter(prefix="/api/v1", tags=["system"])


@router.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@router.get("/version")
async def version() -> dict[str, str]:
    return {"name": "llm-d-bench", "version": API_VERSION}