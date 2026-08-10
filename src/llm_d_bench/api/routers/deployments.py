"""Deployment catalog routes backed by sandbox guide adapters."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/v1/deployments", tags=["deployment"])


class GuideValidationRequest(BaseModel):
    cluster_snapshot: dict[str, Any] = Field(default_factory=dict)
    overrides: dict[str, Any] = Field(default_factory=dict)


@router.get("/guides")
async def list_deployment_guides(request: Request) -> dict[str, Any]:
    return {"items": request.app.state.guide_catalog.as_response()}


@router.post("/guides/{guide_id}:validate")
async def validate_deployment_guide(
    guide_id: str,
    payload: GuideValidationRequest,
    request: Request,
) -> dict[str, Any]:
    result = request.app.state.guide_catalog.validate(guide_id, payload.cluster_snapshot, payload.overrides)
    return {"guide_id": guide_id, "accepted": result.accepted, "reasons": result.reasons}


@router.get("")
async def list_deployments() -> dict[str, list[Any]]:
    return {"items": []}
