"""Legacy PD search routes mapped to unified Run."""

from __future__ import annotations

from typing import Any, Dict

from fastapi import APIRouter, Request, Response

from llm_d_bench.api.models.pd_search import PDSearchRequest
from llm_d_bench.core.run_models import RunStatus, RunType
from llm_d_bench.migration.legacy_runs import build_legacy_task_response, build_run_from_legacy_payload
from llm_d_bench.services.pd_search_service import PDSearchService

router = APIRouter(tags=["search", "legacy"])


async def _create_pd_search_task(request_body: PDSearchRequest, request: Request) -> Dict[str, Any]:
    payload = request_body.model_dump(mode="json")
    candidate_batch = await request.app.state.pd_search_service.generate_candidates(request_body)
    payload["candidate_batch"] = {
        "candidates": candidate_batch.candidates,
        "provider": candidate_batch.provider_name,
        "provider_version": candidate_batch.provider_version,
        **candidate_batch.source_payload,
    }
    payload["guides"] = [
        {
            "guide_ref": "pd-search",
            "guide_variant": payload.get("gpu_type") or "default",
            "model_id": payload.get("model_name"),
        }
    ]
    payload["workloads"] = [
        {
            "workload_id": payload.get("workload", {}).get("workload_id") or "pd-search-workload",
            "version": "v1",
            **(payload.get("workload") or {}),
            "sla": payload.get("constraints") or {},
        }
    ]
    run = build_run_from_legacy_payload(run_type=RunType.SEARCH, payload=payload, created_by="legacy-pd-search")
    request.app.state.run_store.create_run(run)
    request.app.state.run_store.transition_run(run.id, RunStatus.QUEUED, reason="legacy pd-search accepted")
    request.app.state.run_store.link_legacy_id("pd-search", run.id, run.id)
    response = build_legacy_task_response(run=run, task_type="pd-search")
    response["candidate_count"] = len(candidate_batch.candidates)
    response["candidate_provider"] = candidate_batch.provider_name
    return response


@router.post("/api/v1/pd-search/tasks")
async def create_pd_search_task(request_body: PDSearchRequest, request: Request) -> Dict[str, Any]:
    return await _create_pd_search_task(request_body, request)


@router.post("/api/pd-search/tasks", deprecated=True)
async def create_legacy_pd_search_task(
    request_body: PDSearchRequest,
    request: Request,
    response: Response,
) -> Dict[str, Any]:
    response.headers["Deprecation"] = "true"
    response.headers["Link"] = '</api/v1/pd-search/tasks>; rel="successor-version"'
    return await _create_pd_search_task(request_body, request)


@router.post("/api/benchmark/pd-search", deprecated=True)
async def create_legacy_benchmark_pd_search_task(
    request_body: PDSearchRequest,
    request: Request,
    response: Response,
) -> Dict[str, Any]:
    response.headers["Deprecation"] = "true"
    response.headers["Link"] = '</api/v1/pd-search/tasks>; rel="successor-version"'
    return await _create_pd_search_task(request_body, request)
