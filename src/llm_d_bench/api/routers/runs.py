"""Unified Run APIs."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from llm_d_bench.api.problem_details import ProblemDetailsException
from llm_d_bench.core.run_models import (
    ProblemDetailsModel,
    Run,
    RunGuide,
    RunStatus,
    RunType,
    create_shared_workloads,
    expand_run_cases,
    stable_hash,
)
from llm_d_bench.core.run_state import InvalidStateTransitionError
from llm_d_bench.core.run_store import JsonRunStore, RunStoreError, VersionConflictError

router = APIRouter(prefix="/api/v1/runs", tags=["runs"])


class CreateRunRequest(BaseModel):
    type: RunType
    cluster_id: str = "default-cluster"
    guides: List[Dict[str, Any]] = Field(default_factory=list)
    workloads: List[Dict[str, Any]] = Field(default_factory=list)
    input_spec: Dict[str, Any] = Field(default_factory=dict)
    provenance: Dict[str, Any] = Field(default_factory=dict)
    created_by: str = "api"


class TransitionRunRequest(BaseModel):
    status: RunStatus
    expected_version: Optional[int] = None
    reason: Optional[str] = None
    failure: Optional[ProblemDetailsModel] = None


class UpdateRunCaseRequest(BaseModel):
    status: RunStatus
    failure: Optional[ProblemDetailsModel] = None


def _store(request: Request) -> JsonRunStore:
    return request.app.state.run_store


@router.post("", response_model=Run)
async def create_run(payload: CreateRunRequest, request: Request) -> Run:
    guides = [RunGuide.model_validate(item) for item in payload.guides]
    if not guides:
        raise ProblemDetailsException(
            status=422,
            title="invalid request",
            detail="guides must contain at least one item",
            code="invalid_input",
        )

    workloads = create_shared_workloads(payload.workloads)
    input_spec = payload.input_spec or {
        "guides": payload.guides,
        "workloads": payload.workloads,
    }

    run = Run(
        type=payload.type,
        status=RunStatus.DRAFT,
        cluster_id=payload.cluster_id,
        input_spec=input_spec,
        input_hash=stable_hash(input_spec),
        provenance=payload.provenance,
        guides=guides,
        workloads=workloads,
        created_by=payload.created_by,
    )
    run.cases = expand_run_cases(run.id, run.guides, run.workloads)

    try:
        _store(request).create_run(run)
    except RunStoreError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return run


@router.get("", response_model=List[Run])
async def list_runs(request: Request, status: Optional[RunStatus] = None) -> List[Run]:
    return _store(request).list_runs(status=status)


@router.get("/{run_id}", response_model=Run)
async def get_run(run_id: str, request: Request) -> Run:
    run = _store(request).get_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="run not found")
    return run


@router.post("/{run_id}/transition", response_model=Run)
async def transition_run(run_id: str, payload: TransitionRunRequest, request: Request) -> Run:
    try:
        return _store(request).transition_run(
            run_id,
            payload.status,
            expected_version=payload.expected_version,
            reason=payload.reason,
            failure=payload.failure,
        )
    except InvalidStateTransitionError as exc:
        raise ProblemDetailsException(
            status=409,
            title="invalid state transition",
            detail=str(exc),
            code="invalid_state_transition",
        ) from exc
    except VersionConflictError as exc:
        raise ProblemDetailsException(
            status=409,
            title="version conflict",
            detail=str(exc),
            code="version_conflict",
        ) from exc
    except RunStoreError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/{run_id}/events")
async def list_run_events(run_id: str, request: Request) -> Dict[str, Any]:
    return {
        "run_id": run_id,
        "events": [event.model_dump(mode="json") for event in _store(request).list_events(run_id)],
    }


@router.post("/{run_id}/cases/{case_id}/status", response_model=Run)
async def update_run_case_status(
    run_id: str,
    case_id: str,
    payload: UpdateRunCaseRequest,
    request: Request,
) -> Run:
    store = _store(request)
    try:
        run = store.update_case_status(run_id, case_id, payload.status, failure=payload.failure)
        original_cases = [case for case in run.cases if case.parent_case_id is None]
        terminal = {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED}
        if original_cases and all(case.status in terminal for case in original_cases):
            successful = any(case.status == RunStatus.SUCCEEDED for case in original_cases)
            failed = any(case.status == RunStatus.FAILED for case in original_cases)
            target = RunStatus.PARTIALLY_SUCCEEDED if successful and failed else (
                RunStatus.SUCCEEDED if successful else RunStatus.FAILED
            )
            if run.status == RunStatus.QUEUED:
                run = store.transition_run(run_id, RunStatus.RUNNING, reason="run case started")
            if run.status == RunStatus.RUNNING:
                run = store.transition_run(run_id, target, reason="run case aggregation")
        return run
    except RunStoreError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.post("/{run_id}/cases/{case_id}/retry")
async def retry_failed_run_case(run_id: str, case_id: str, request: Request) -> Dict[str, Any]:
    try:
        retry = _store(request).retry_failed_case(run_id, case_id)
        return {"run_id": run_id, "run_case": retry.model_dump(mode="json")}
    except RunStoreError as exc:
        raise ProblemDetailsException(
            status=409,
            title="run case cannot be retried",
            detail=str(exc),
            code="invalid_state_transition",
        ) from exc


@router.post("/recovery/reconcile")
async def reconcile_runs(request: Request) -> Dict[str, Any]:
    return _store(request).recover_incomplete_runs()
