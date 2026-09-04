"""HTTP API for the Model Cache module: request/list/retry/delete model downloads."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, HTTPException

from llm_d_bench.model_cache import huggingface_hub
from llm_d_bench.model_cache.contracts import (
    HuggingFaceModelDetail,
    HuggingFaceModelSummary,
    ModelCacheCreateRequest,
    ModelCacheEntry,
)
from llm_d_bench.model_cache.service import (
    ModelCacheInvalidStateError,
    ModelCacheNotFoundError,
    ModelCatalogNotSupportedError,
    default_service,
)
from llm_d_bench.utils.problems import problem

router = APIRouter(prefix="/api/v1/model-cache", tags=["model-cache"])
logger = logging.getLogger(__name__)
_service = default_service()


def _payload(entry: ModelCacheEntry) -> dict:
    return entry.api_payload()


@router.get("/entries")
async def list_entries(cluster_id: str = "", storage_volume_id: str = "") -> dict:
    entries = await _service.list(cluster_id=cluster_id or None, storage_volume_id=storage_volume_id or None)
    return {"items": [_payload(entry) for entry in entries]}


@router.get("/entries/{entry_id}")
async def get_entry(entry_id: str) -> dict:
    try:
        entry = await _service.get(entry_id)
    except ModelCacheNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return _payload(entry)


@router.post("/entries", status_code=202)
async def create_entry(request: ModelCacheCreateRequest) -> dict:
    try:
        entry = await _service.request_download(request)
    except ModelCatalogNotSupportedError as error:
        return problem(501, "Model Catalog not supported", str(error), "model_catalog_not_supported")
    except ValueError as error:
        return problem(409, "Storage volume not usable", str(error), "storage_volume_not_ready")
    logger.info(
        "event=model_cache_download_requested entry_id=%s volume_id=%s cluster_id=%s",
        entry.id,
        entry.storage_volume_id,
        entry.cluster_id,
    )
    asyncio.create_task(_provision(entry.id))
    return _payload(entry)


async def _provision(entry_id: str) -> None:
    try:
        await _service.provision(entry_id)
    except Exception:
        logger.exception("event=model_cache_provision_failed entry_id=%s", entry_id)


@router.post("/entries/{entry_id}/retry", status_code=202)
async def retry_entry(entry_id: str) -> dict:
    try:
        entry = _service.retry(entry_id)
    except ModelCacheNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except ModelCacheInvalidStateError as error:
        return problem(409, "Entry cannot be retried", str(error), "model_cache_invalid_state")
    logger.info("event=model_cache_retry_requested entry_id=%s", entry_id)
    asyncio.create_task(_provision(entry_id))
    return _payload(entry)


@router.delete("/entries/{entry_id}", status_code=202)
async def delete_entry(entry_id: str) -> dict:
    try:
        entry = await _service.request_delete(entry_id)
    except ModelCacheNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    if entry is None:
        # Removed synchronously: it never reached ``ready``, so there was
        # nothing on the shared volume that needed a mount-dependent cleanup
        # Job (see ``service.request_delete``). Nothing left to provision.
        logger.info("event=model_cache_deleted_immediately entry_id=%s", entry_id)
        return {"id": entry_id, "status": "deleted"}
    logger.info("event=model_cache_delete_requested entry_id=%s", entry_id)
    asyncio.create_task(_provision_delete(entry_id))
    return _payload(entry)


@router.get("/entries/{entry_id}/logs")
async def get_entry_logs(entry_id: str, node: str = "") -> dict:
    try:
        logs = await _service.get_logs(entry_id, node=node or None)
    except ModelCacheNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return {"logs": logs}


async def _provision_delete(entry_id: str) -> None:
    try:
        await _service.provision_delete(entry_id)
        logger.info("event=model_cache_deleted entry_id=%s", entry_id)
    except Exception:
        logger.exception("event=model_cache_delete_failed entry_id=%s", entry_id)


@router.get("/huggingface/search")
async def search_huggingface_models(query: str = "", limit: int = 20) -> dict:
    needle = query.strip()
    if not needle:
        return {"items": []}
    try:
        raw_items = await huggingface_hub.search_models(needle, limit=limit)
    except huggingface_hub.HuggingFaceHubError as error:
        return problem(502, "HuggingFace Hub unavailable", str(error), "huggingface_hub_unavailable")
    items = [HuggingFaceModelSummary.from_hub_json(item).model_dump(mode="json", by_alias=True) for item in raw_items]
    return {"items": items}


@router.get("/huggingface/models/{repo_id:path}")
async def get_huggingface_model(repo_id: str) -> dict:
    try:
        payload = await huggingface_hub.get_model_detail(repo_id)
    except huggingface_hub.HuggingFaceModelNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except huggingface_hub.HuggingFaceHubError as error:
        return problem(502, "HuggingFace Hub unavailable", str(error), "huggingface_hub_unavailable")
    return HuggingFaceModelDetail.from_hub_payload(payload).model_dump(mode="json", by_alias=True)

