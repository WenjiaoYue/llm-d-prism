"""HTTP routes for cluster management (kubeconfig upload) and overview."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime
from pathlib import Path

from fastapi import APIRouter, File, Form, Query, Response, UploadFile
from pydantic import ValidationError

from llm_d_bench.cluster import registry, service, sessions
from llm_d_bench.cluster.errors import ClusterOverviewError
from llm_d_bench.cluster.models import (
    ClusterRecord,
    ClusterSessionResponse,
    ClusterSettingsUpdateRequest,
    ClustersResponse,
    CreateClusterResponse,
    HfTokenSecretCreateRequest,
    HfTokenSecretRef,
    KubernetesSummary,
    NodeMaintenanceRequest,
    NodeMaintenanceResponse,
    OverviewResponse,
    ProxyConfigDTO,
    RepoDownloadStatus,
    SoftwareDownloadRequest,
    SoftwareDownloadStatusResponse,
)
from llm_d_bench.cluster import repo_downloads

router = APIRouter(prefix="/api/cluster", tags=["cluster"])
legacy_router = APIRouter(prefix="/api/cluster-overview", tags=["cluster-overview"])


def _record(cluster: registry.Cluster, *, ready: bool = False) -> ClusterRecord:
    return ClusterRecord(
        id=cluster.id,
        name=cluster.name,
        description=cluster.description,
        created_at=cluster.created_at,
        ready=ready,
        proxy=ProxyConfigDTO(
            mode=cluster.proxy_mode,
            httpProxy=cluster.http_proxy,
            httpsProxy=cluster.https_proxy,
            noProxy=cluster.no_proxy,
        ),
        llmDRef=cluster.llm_d_ref,
        llmDBenchmarkRef=cluster.llm_d_benchmark_ref,
        llmDRepoPath=cluster.llm_d_repo_path,
        llmDBenchmarkRepoPath=cluster.llm_d_benchmark_repo_path,
        draft=cluster.draft,
    )


def _inactive() -> ClusterOverviewError:
    return ClusterOverviewError("Cluster session is no longer active", status_code=404, code="cluster_session_inactive")


@router.get("/clusters", response_model=ClustersResponse)
async def list_clusters(include_drafts: bool = Query(default=False, alias="includeDrafts")) -> ClustersResponse:
    clusters = service.list_clusters(include_drafts=include_drafts)
    ready_flags = await asyncio.gather(*(service.cluster_is_ready(cluster) for cluster in clusters))
    return ClustersResponse(
        items=[_record(cluster, ready=is_ready) for cluster, is_ready in zip(clusters, ready_flags)],
    )


@router.post("/clusters", response_model=CreateClusterResponse, status_code=201)
async def create_cluster(
    name: str = Form(..., min_length=1, max_length=128),
    description: str = Form(default="", max_length=4096),
    file: UploadFile = File(...),
    proxy: str | None = Form(default=None),
    llmDRef: str | None = Form(default=None),
    llmDBenchmarkRef: str | None = Form(default=None),
    draft: bool = Form(default=False),
) -> CreateClusterResponse:
    raw = await file.read()
    try:
        kubeconfig_text = raw.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ClusterOverviewError(
            "Kubeconfig must be UTF-8 text", status_code=422, code="invalid_kubeconfig"
        ) from error
    proxy_config = _parse_proxy_form_field(proxy)
    cluster, session = service.create_cluster(
        name,
        description,
        kubeconfig_text,
        proxy_mode=proxy_config.mode,
        http_proxy=proxy_config.http_proxy,
        https_proxy=proxy_config.https_proxy,
        no_proxy=proxy_config.no_proxy,
        llm_d_ref=(llmDRef or "").strip() or None,
        llm_d_benchmark_ref=(llmDBenchmarkRef or "").strip() or None,
        draft=draft,
    )
    return CreateClusterResponse(cluster=_record(cluster), session_id=session.id if session else None)


def _parse_proxy_form_field(raw: str | None) -> ProxyConfigDTO:
    if not raw or not raw.strip():
        return ProxyConfigDTO()
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as error:
        raise ClusterOverviewError("proxy must be valid JSON", status_code=422, code="invalid_proxy_config") from error
    try:
        return ProxyConfigDTO.model_validate(payload)
    except ValidationError as error:
        raise ClusterOverviewError(str(error), status_code=422, code="invalid_proxy_config") from error


@router.patch("/clusters/{cluster_id}", response_model=CreateClusterResponse)
async def update_cluster(cluster_id: str, payload: ClusterSettingsUpdateRequest) -> CreateClusterResponse:
    """Patch a cluster's name/description/proxy/version-pin settings (wizard Step 2/3,
    or the Clusters overview page's "Edit cluster" action)."""
    cluster = service.update_cluster_settings(
        cluster_id,
        name=payload.name,
        description=payload.description,
        proxy_mode=payload.proxy.mode if payload.proxy is not None else None,
        http_proxy=payload.proxy.http_proxy if payload.proxy is not None else None,
        https_proxy=payload.proxy.https_proxy if payload.proxy is not None else None,
        no_proxy=payload.proxy.no_proxy if payload.proxy is not None else None,
        llm_d_ref=payload.llm_d_ref,
        llm_d_benchmark_ref=payload.llm_d_benchmark_ref,
        draft=payload.draft,
    )
    is_ready = await service.cluster_is_ready(cluster)
    return CreateClusterResponse(cluster=_record(cluster, ready=is_ready))


def _download_status_response(cluster_id: str) -> SoftwareDownloadStatusResponse:
    llm_d = repo_downloads.get_status(cluster_id, "llm-d")
    llm_d_benchmark = repo_downloads.get_status(cluster_id, "llm-d-benchmark")
    return SoftwareDownloadStatusResponse(
        llmD=RepoDownloadStatus(ref=llm_d.ref, state=llm_d.state, path=llm_d.path, error=llm_d.error),
        llmDBenchmark=RepoDownloadStatus(
            ref=llm_d_benchmark.ref, state=llm_d_benchmark.state, path=llm_d_benchmark.path, error=llm_d_benchmark.error
        ),
    )


async def _download_and_record(cluster_id: str, repo: repo_downloads.RepoName, ref: str) -> None:
    try:
        path = await repo_downloads.ensure_downloaded(cluster_id, repo, ref)
    except Exception:
        # Failure is already captured in repo_downloads' in-memory status
        # (polled via GET below); nothing further to persist on the cluster.
        return
    if repo == "llm-d":
        service.record_repo_download(cluster_id, llm_d_ref=ref, llm_d_repo_path=str(path))
    else:
        service.record_repo_download(cluster_id, llm_d_benchmark_ref=ref, llm_d_benchmark_repo_path=str(path))


@router.post("/clusters/{cluster_id}/software-downloads", response_model=SoftwareDownloadStatusResponse, status_code=202)
async def create_software_downloads(cluster_id: str, payload: SoftwareDownloadRequest) -> SoftwareDownloadStatusResponse:
    """Kick off real downloads of the llm-d / llm-d-benchmark refs selected in the
    wizard's Software Versions step (cached under ``~/.cache/llm-d-bench/repos``;
    see ``llm_d_bench.cluster.repo_downloads``). Poll via the GET below."""
    registry.require_cluster(cluster_id)
    llm_d_ref = (payload.llm_d_ref or "").strip()
    llm_d_benchmark_ref = (payload.llm_d_benchmark_ref or "").strip()
    if llm_d_ref:
        asyncio.create_task(_download_and_record(cluster_id, "llm-d", llm_d_ref))
    if llm_d_benchmark_ref:
        asyncio.create_task(_download_and_record(cluster_id, "llm-d-benchmark", llm_d_benchmark_ref))
    return _download_status_response(cluster_id)


@router.get("/clusters/{cluster_id}/software-downloads", response_model=SoftwareDownloadStatusResponse)
async def read_software_downloads(cluster_id: str) -> SoftwareDownloadStatusResponse:
    registry.require_cluster(cluster_id)
    return _download_status_response(cluster_id)



@router.post("/clusters/{cluster_id}/hf-token-secrets", response_model=HfTokenSecretRef, status_code=201)
async def create_hf_token_secret(cluster_id: str, payload: HfTokenSecretCreateRequest) -> HfTokenSecretRef:
    """Create a standalone HF_TOKEN Secret (wizard Step 4); reference it afterwards
    via a normal Model Cache ``existing-secret`` token source."""
    cluster = registry.require_cluster(cluster_id)
    try:
        ref = await service.create_hf_token_secret(cluster, payload.namespace, payload.name, payload.token)
    except ClusterOverviewError:
        raise
    except FileNotFoundError as error:
        raise ClusterOverviewError(str(error), status_code=503, code="kubectl_unavailable") from error
    except TimeoutError as error:
        raise ClusterOverviewError(str(error), status_code=504, code="kubectl_timeout") from error
    return HfTokenSecretRef(**ref)


@router.delete("/clusters/{cluster_id}", status_code=204)
async def delete_cluster(cluster_id: str) -> Response:
    try:
        await service.delete_cluster(cluster_id)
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
