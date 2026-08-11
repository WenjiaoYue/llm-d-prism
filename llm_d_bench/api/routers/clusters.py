"""Cluster routes (Phase 1 skeleton)."""

from __future__ import annotations

from fastapi import APIRouter

router = APIRouter(prefix="/api/v1/clusters", tags=["system"])


@router.get("")
async def list_clusters() -> dict:
    return {
        "items": [
            {
                "id": "default-cluster",
                "name": "default-cluster",
                "status": "ready",
            }
        ]
    }
