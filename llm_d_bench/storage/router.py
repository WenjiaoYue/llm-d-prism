"""HTTP API for the Storage module: register/list/delete storage volumes."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response

from llm_d_bench.storage.contracts import (
    StorageVolume,
    StorageVolumeCreateRequest,
    StorageVolumeStatus,
)
from llm_d_bench.storage.service import (
    StorageVolumeInUseError,
    compute_node_drift,
    default_service,
    discover_nodes,
    discover_storage_classes,
    list_execution_refs,
    storage_resource_statuses,
)
from llm_d_bench.storage.store import StorageVolumeStoreError
from llm_d_bench.utils.problems import problem

router = APIRouter(prefix="/api/v1/storage", tags=["storage"])
logger = logging.getLogger(__name__)
_service = default_service()


def _payload(volume: StorageVolume, *, nodes_added: list[str] | None = None) -> dict:
    payload = volume.api_payload(in_use_count=len(list_execution_refs(volume.id)))
    payload["nodesAdded"] = nodes_added or []
    return payload


async def _payloads(volumes: list[StorageVolume]) -> list[dict]:
    drift = await compute_node_drift(volumes)
    return [_payload(volume, nodes_added=drift.get(volume.id)) for volume in volumes]


@router.get("/volumes")
async def list_volumes(
    cluster_id: str = "",
    kind: str = "",
    status: str = "",
    purpose: str = "",
    query: str = "",
) -> dict:
    needle = query.strip().lower()
    volumes = _service.list()
    if cluster_id:
        volumes = [volume for volume in volumes if volume.cluster_id == cluster_id]
    if kind:
        volumes = [volume for volume in volumes if volume.kind.value == kind]
    if status:
        volumes = [volume for volume in volumes if volume.status.value == status]
    if purpose:
        volumes = [volume for volume in volumes if purpose in {item.value for item in volume.purposes}]
    if needle:
        volumes = [volume for volume in volumes if needle in volume.name.lower()]
    return {"items": await _payloads(volumes)}


@router.get("/volumes/{volume_id}")
async def get_volume(volume_id: str) -> dict:
    volume = _service.get(volume_id)
    if volume is None:
        raise HTTPException(status_code=404, detail=f"storage volume not found: {volume_id}")
    drift = await compute_node_drift([volume])
    return _payload(volume, nodes_added=drift.get(volume.id))


@router.get("/volume-resource-status")
async def get_volume_resource_status(
    volume_ids: list[str] = Query(default=[], alias="volume_id"),
) -> dict:
    volumes = [_service.get(volume_id) for volume_id in dict.fromkeys(volume_ids)]
    found = [volume for volume in volumes if volume is not None]
    return {"items": await storage_resource_statuses(found)}


@router.post("/volumes", status_code=202)
async def create_volume(request: StorageVolumeCreateRequest) -> dict:
    requested_name = request.name.strip()
    name = requested_name or f"storage-{request.kind.value}"
    existing_names = {existing.name.strip().lower() for existing in _service.list()}
    if name.lower() in existing_names:
        if requested_name:
            return problem(
                409,
                "Storage name already in use",
                f"A storage volume named '{name}' already exists. Choose a different name.",
                "storage_volume_name_conflict",
            )
        # The auto-generated default name (e.g. a second unnamed
        # local-disk volume) collided -- disambiguate instead of silently
        # colliding, since names are otherwise unique across all volumes.
        suffix = 2
        while f"{name}-{suffix}".lower() in existing_names:
            suffix += 1
        name = f"{name}-{suffix}"
    volume = StorageVolume(
        clusterId=request.cluster_id,
        name=name,
        kind=request.kind,
        status=StorageVolumeStatus.PENDING,
        capacity=request.capacity,
        readOnly=request.read_only,
        purposes=request.purposes,
        localDisk=request.local_disk,
        nfs=request.nfs,
        dynamicPvc=request.dynamic_pvc,
    )
    _service.register_pending(volume)
    logger.info("event=storage_volume_create_requested volume_id=%s kind=%s cluster_id=%s", volume.id, volume.kind.value, volume.cluster_id)
    asyncio.create_task(_provision(volume.id))
    return _payload(volume)


async def _provision(volume_id: str) -> None:
    try:
        await _service.provision(volume_id)
        volume = _service.get(volume_id)
        if volume is not None:
            logger.info("event=storage_volume_provisioned volume_id=%s status=%s", volume_id, volume.status.value)
    except Exception:
        logger.exception("event=storage_volume_provision_failed volume_id=%s", volume_id)


@router.post("/volumes/{volume_id}/acknowledge-nodes")
async def acknowledge_volume_nodes(volume_id: str) -> dict:
    """Clear a ``local-disk`` volume's node-drift warning by rebaselining ``known_nodes``.

    Call after manually confirming/replicating the hostPath content onto the
    node(s) ``nodesAdded`` reported as new.
    """
    try:
        volume = await _service.acknowledge_nodes(volume_id)
    except StorageVolumeStoreError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    logger.info("event=storage_volume_nodes_acknowledged volume_id=%s", volume_id)
    return _payload(volume, nodes_added=[])


@router.delete("/volumes/{volume_id}", status_code=204)
async def delete_volume(volume_id: str):
    try:
        await _service.delete(volume_id)
    except StorageVolumeStoreError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except StorageVolumeInUseError as error:
        detail_parts = []
        if error.execution_ids:
            detail_parts.append(f"deployment execution(s): {', '.join(error.execution_ids)}")
        if error.model_cache_entry_ids:
            detail_parts.append(f"model cache entr(y/ies): {', '.join(error.model_cache_entry_ids)}")
        return problem(
            409,
            "Storage volume is in use",
            f"storage volume is referenced by {'; '.join(detail_parts)}",
            "storage_volume_in_use",
        )
    logger.info("event=storage_volume_deleted volume_id=%s", volume_id)
    return Response(status_code=204)


@router.get("/storage-classes")
async def list_storage_classes(cluster_id: str = Query(..., min_length=1)) -> dict:
    try:
        classes = await discover_storage_classes(cluster_id)
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return {"items": [item.model_dump(mode="json", by_alias=True) for item in classes]}


@router.get("/nodes")
async def list_nodes(cluster_id: str = Query(..., min_length=1)) -> dict:
    try:
        nodes = await discover_nodes(cluster_id)
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return {"items": [item.model_dump(mode="json", by_alias=True) for item in nodes]}
