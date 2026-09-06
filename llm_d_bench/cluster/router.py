"""HTTP routes for cluster management (kubeconfig upload) and overview."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, File, Form, Query, Response, UploadFile

from llm_d_bench.cluster import registry, service, sessions
from llm_d_bench.cluster.errors import ClusterOverviewError
from llm_d_bench.cluster.models import (
    ClusterRecord,
    ClusterSessionResponse,
    ClustersResponse,
    CreateClusterResponse,
    KubernetesSummary,
    NodeMaintenanceRequest,
    NodeMaintenanceResponse,
    OverviewResponse,
)

router = APIRouter(prefix="/api/cluster", tags=["cluster"])
legacy_router = APIRouter(prefix="/api/cluster-overview", tags=["cluster-overview"])


def _record(cluster: registry.Cluster, *, ready: bool = False) -> ClusterRecord:
    return ClusterRecord(
        id=cluster.id,
        name=cluster.name,
        description=cluster.description,
        created_at=cluster.created_at,
        ready=ready,
    )


def _inactive() -> ClusterOverviewError:
    return ClusterOverviewError("Cluster session is no longer active", status_code=404, code="cluster_session_inactive")


@router.get("/clusters", response_model=ClustersResponse)
async def list_clusters() -> ClustersResponse:
    clusters = service.list_clusters()
    ready_flags = await asyncio.gather(*(service.cluster_is_ready(cluster) for cluster in clusters))
    return ClustersResponse(
        items=[_record(cluster, ready=is_ready) for cluster, is_ready in zip(clusters, ready_flags)],
    )


@router.post("/clusters", response_model=CreateClusterResponse, status_code=201)
async def create_cluster(
    name: str = Form(..., min_length=1, max_length=128),
    description: str = Form(default="", max_length=4096),
    file: UploadFile = File(...),
) -> CreateClusterResponse:
    raw = await file.read()
    try:
        kubeconfig_text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ClusterOverviewError(
            "Kubeconfig must be UTF-8 text", status_code=422, code="invalid_kubeconfig"
        ) from error
    cluster, session = service.create_cluster(name, description, kubeconfig_text)
    return CreateClusterResponse(cluster=_record(cluster), session_id=session.id if session else None)


@router.delete("/clusters/{cluster_id}", status_code=204)
async def delete_cluster(cluster_id: str) -> Response:
    try:
        service.delete_cluster(cluster_id)
    except ClusterOverviewError:
        raise
    return Response(status_code=204)


@router.get("/session", response_model=ClusterSessionResponse)
async def cluster_session(
    cluster_id: str = Query(..., alias="clusterId", min_length=1, max_length=128),
) -> ClusterSessionResponse:
    cluster, session = service.get_cluster_session(cluster_id)
    return ClusterSessionResponse(cluster=_record(cluster, ready=True), session_id=session.id)


@router.get("/overview", response_model=OverviewResponse)
async def overview(
    cluster_id: str = Query(..., alias="clusterId", min_length=1, max_length=128),
) -> OverviewResponse:
    cluster = registry.require_cluster(cluster_id)
    try:
        kubernetes = await service.build_overview(cluster)
    except ClusterOverviewError:
        raise
    except FileNotFoundError as error:
        raise ClusterOverviewError(str(error), status_code=503, code="kubectl_unavailable") from error
    except TimeoutError as error:
        raise ClusterOverviewError(str(error), status_code=504, code="kubectl_timeout") from error
    is_ready = await service.cluster_is_ready(cluster)
    return OverviewResponse(
        cluster=_record(cluster, ready=is_ready),
        fetched_at=datetime.now(UTC).isoformat(),
        kubernetes=KubernetesSummary.model_validate(kubernetes),
    )


@router.get("/model-secrets")
async def model_secrets(
    cluster_id: str = Query(..., alias="clusterId", min_length=1, max_length=128),
) -> dict[str, object]:
    cluster = registry.require_cluster(cluster_id)
    return {
        "hostManagedAvailable": (Path.home() / ".cache" / "huggingface" / "token").is_file(),
        "items": await service.list_model_secrets(cluster),
    }


async def _apply_node_maintenance(
    cluster_id: str, payload: NodeMaintenanceRequest, *, disabled: bool
) -> NodeMaintenanceResponse:
    cluster = registry.require_cluster(cluster_id)
    try:
        items = await service.set_node_maintenance(cluster, payload.names, disabled=disabled)
    except ClusterOverviewError:
        raise
    except FileNotFoundError as error:
        raise ClusterOverviewError(str(error), status_code=503, code="kubectl_unavailable") from error
    except TimeoutError as error:
        raise ClusterOverviewError(str(error), status_code=504, code="kubectl_timeout") from error
    return NodeMaintenanceResponse(items=items)


@router.post("/clusters/{cluster_id}/nodes/cordon", response_model=NodeMaintenanceResponse)
async def cordon_nodes(cluster_id: str, payload: NodeMaintenanceRequest) -> NodeMaintenanceResponse:
    """Enter maintenance mode: mark the given worker nodes unschedulable.

    This only stops *new* Pods from being scheduled onto these nodes; Pods
    already running there keep running (no eviction/drain is performed).
    """
    return await _apply_node_maintenance(cluster_id, payload, disabled=True)


@router.post("/clusters/{cluster_id}/nodes/uncordon", response_model=NodeMaintenanceResponse)
async def uncordon_nodes(cluster_id: str, payload: NodeMaintenanceRequest) -> NodeMaintenanceResponse:
    """Exit maintenance mode: mark the given worker nodes schedulable again."""
    return await _apply_node_maintenance(cluster_id, payload, disabled=False)


@legacy_router.get("/sessions/{session_id}")
async def get_overview_session(session_id: str) -> dict[str, object]:
    try:
        session = sessions.require_active_session(session_id)
    except ValueError:
        raise _inactive()
    return {
        "id": session.id,
        "serverId": session.server_id,
        "createdAt": session.created_at,
        "status": "connected",
    }


@legacy_router.post("/sessions/{session_id}/disconnect", status_code=204)
async def disconnect(session_id: str) -> Response:
    if not sessions.close_session(session_id):
        raise _inactive()
    return Response(status_code=204)
