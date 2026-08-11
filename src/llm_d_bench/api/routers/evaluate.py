"""Unified Evaluate API for comparable Benchmark and Suite runs."""

from __future__ import annotations

import asyncio
import os
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, Header, Request
from pydantic import BaseModel, ConfigDict, Field

from llm_d_bench.api.problem_details import ProblemDetailsException
from llm_d_bench.core.run_models import Run, RunStatus, RunType, stable_hash
from llm_d_bench.core.run_store import RunStoreError
from llm_d_bench.services.evaluate_service import EvaluateService, EvaluateValidationError
from llm_d_bench.services.prism_publication import PrismPublicationError, PublicationConflictError
from llm_d_bench.services.workload_catalog import WorkloadCatalogError

router = APIRouter(prefix="/api/v1/evaluate", tags=["benchmark", "runs"])
service = EvaluateService()


class GuideSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str | None = None
    guide_ref: str
    guide_variant: str | None = None
    model_id: str | None = None
    deployment_config: dict[str, Any] = Field(default_factory=dict)


class WorkloadSpec(BaseModel):
    model_config = ConfigDict(extra="allow")

    workload_id: str
    version: str = "v1"
    catalog_id: str | None = None
    dataset_ref: str | None = None
    sla: dict[str, Any] = Field(default_factory=dict)


class EvaluateRunRequest(BaseModel):
    name: str = "evaluate-run"
    cluster_id: str = "default-cluster"
    guides: list[GuideSpec] = Field(default_factory=list)
    workloads: list[WorkloadSpec] | None = None
    provenance: dict[str, Any] = Field(default_factory=dict)


class PublishEvaluateRunRequest(BaseModel):
    target_state: Literal["submitted_pending_review", "unlisted"] = "submitted_pending_review"


def _payload(request: EvaluateRunRequest, catalog: Any) -> tuple[list[dict[str, Any]], list[dict[str, Any]] | None]:
    workloads = (
        None if request.workloads is None else [item.model_dump(exclude_none=True) for item in request.workloads]
    )
    if workloads is not None:
        workloads = [_resolve_catalog_workload(workload, catalog) for workload in workloads]
    return (
        [guide.model_dump(exclude_none=True) for guide in request.guides],
        workloads,
    )


def _resolve_catalog_workload(workload: dict[str, Any], catalog: Any) -> dict[str, Any]:
    catalog_id = workload.pop("catalog_id", None)
    if catalog_id is None:
        return workload
    if catalog_id != workload["workload_id"]:
        raise ProblemDetailsException(
            status=422,
            title="invalid workload reference",
            detail="catalog_id must match workload_id",
            code="constraint_violation",
        )
    try:
        snapshot = catalog.resolve(catalog_id, workload["version"])
    except WorkloadCatalogError as exc:
        raise ProblemDetailsException(
            status=404,
            title="workload not found",
            detail=str(exc),
            code="workload_not_found",
        ) from exc
    profile_overrides = {
        key: value
        for key, value in workload.items()
        if key not in {"workload_id", "version", "dataset_ref", "sla"} and snapshot.get(key) != value
    }
    if profile_overrides:
        fields = ", ".join(sorted(profile_overrides))
        raise ProblemDetailsException(
            status=422,
            title="invalid workload reference",
            detail=f"catalog-backed workloads cannot override registered fields: {fields}",
            code="constraint_violation",
        )
    metadata = {key: workload[key] for key in {"dataset_ref", "sla"} if key in workload}
    return {**snapshot, **metadata}


@router.get("/templates")
async def list_evaluate_templates(request: Request) -> dict[str, Any]:
    return {
        "items": [
            {
                "id": f"{definition.workload_id}@{definition.version}",
                "name": definition.name,
                "workload": {"catalog_id": definition.workload_id, **definition.snapshot},
            }
            for definition in request.app.state.workload_catalog.list_definitions()
        ]
    }


@router.get("/guides")
async def list_evaluate_guides(request: Request) -> dict[str, Any]:
    """Return only deployment-approved Guides from the server-side catalog."""
    return {"items": request.app.state.guide_catalog.as_response()}


def _validate_registered_guides(request: Request, guides: list[dict[str, Any]]) -> None:
    catalog = request.app.state.guide_catalog
    if not catalog.list_definitions():
        return
    unknown = [guide["guide_ref"] for guide in guides if catalog.get_adapter(guide["guide_ref"]) is None]
    if unknown:
        raise ProblemDetailsException(
            status=422,
            title="unregistered Evaluate Guide",
            detail=f"the following Guides are not approved for deployment: {', '.join(unknown)}",
            code="unsupported_guide_mapping",
        )


def _validate_deployment_inputs(request: Request, guides: list[dict[str, Any]]) -> None:
    """Apply the same registered-adapter validation used before deployment."""
    catalog = request.app.state.guide_catalog
    for guide in guides:
        if catalog.get_adapter(guide["guide_ref"]) is None:
            continue
        overrides = {**guide.get("deployment_config", {}), "model_id": guide.get("model_id")}
        result = catalog.validate(guide["guide_ref"], {}, overrides)
        if not result.accepted:
            reasons = ", ".join(result.reasons)
            raise EvaluateValidationError(f"guide '{guide['guide_ref']}' deployment is invalid: {reasons}")


@router.post("/runs:preview")
async def preview_evaluate_run(payload: EvaluateRunRequest, request: Request) -> dict[str, Any]:
    guides, workloads = _payload(payload, request.app.state.workload_catalog)
    _validate_registered_guides(request, guides)
    try:
        _validate_deployment_inputs(request, guides)
        return service.preview(guides=guides, workloads=workloads).as_dict()
    except EvaluateValidationError as exc:
        raise ProblemDetailsException(
            status=422,
            title="invalid evaluate request",
            detail=str(exc),
            code="constraint_violation",
        ) from exc


@router.get("/runs/{run_id}/results")
async def get_evaluate_results(run_id: str, request: Request) -> dict[str, Any]:
    run = request.app.state.run_store.get_run(run_id)
    if run is None:
        raise ProblemDetailsException(
            status=404,
            title="evaluate run not found",
            detail=f"no evaluate run exists with id '{run_id}'",
            code="run_not_found",
        )
    return service.results_view(run)


async def _kubectl_output(*arguments: str) -> str:
    process = await asyncio.create_subprocess_exec(
        os.environ.get("LLM_D_BENCH_KUBECTL_PATH", "kubectl"),
        *arguments,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate()
    if process.returncode != 0:
        return stderr.decode(errors="replace").strip()
    return stdout.decode(errors="replace").strip()


@router.get("/runs/{run_id}/cases/{case_id}/diagnostics")
async def get_evaluate_case_diagnostics(run_id: str, case_id: str, request: Request) -> dict[str, Any]:
    run = request.app.state.run_store.get_run(run_id)
    case = next((item for item in run.cases if item.id == case_id), None) if run else None
    if case is None:
        raise ProblemDetailsException(
            status=404,
            title="evaluate run case not found",
            detail="the requested case does not belong to this Evaluate run",
            code="run_case_not_found",
        )
    if case.status in {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED}:
        if case.diagnostics_snapshot is not None:
            return {"available": True, "source": "snapshot", **case.diagnostics_snapshot}
        return {
            "available": False,
            "reason": "No Kubernetes diagnostics snapshot was captured for this completed case.",
        }
    namespace_prefix = os.environ.get("LLM_D_BENCH_NAMESPACE_PREFIX", "")
    if not namespace_prefix:
        return {"available": False, "reason": "Kubernetes runtime diagnostics are not configured"}
    namespace = f"{namespace_prefix}{case.guide_id}"
    pods = await _kubectl_output("--namespace", namespace, "get", "pods", "-o", "wide")
    events = await _kubectl_output("--namespace", namespace, "get", "events", "--sort-by=.lastTimestamp")
    logs = await _kubectl_output(
        "--namespace", namespace, "logs", "-l", "llm-d.ai/role=decode", "-c", "modelserver", "--tail=120"
    )
    return {
        "available": True,
        "source": "live",
        "namespace": namespace,
        "pods": pods,
        "events": events,
        "modelserver_logs": logs,
    }


@router.get("/runs")
async def list_evaluate_runs(request: Request) -> dict[str, Any]:
    runs = [run for run in request.app.state.run_store.list_runs() if run.type == RunType.SUITE]
    return {"items": [run.model_dump(mode="json") for run in runs]}


@router.get("/runs/{run_id}")
async def get_evaluate_run(run_id: str, request: Request) -> dict[str, Any]:
    run = request.app.state.run_store.get_run(run_id)
    if run is None or run.type != RunType.SUITE:
        raise ProblemDetailsException(
            status=404,
            title="evaluate run not found",
            detail=f"no evaluate run exists with id '{run_id}'",
            code="run_not_found",
        )
    return run.model_dump(mode="json")


@router.post("/runs/{run_id}:cancel", response_model=Run)
async def cancel_evaluate_run(run_id: str, request: Request) -> Run:
    store = request.app.state.run_store
    run = store.get_run(run_id)
    if run is None:
        raise ProblemDetailsException(
            status=404,
            title="evaluate run not found",
            detail=f"no evaluate run exists with id '{run_id}'",
            code="run_not_found",
        )
    if run.status in {RunStatus.DRAFT, RunStatus.QUEUED}:
        return store.transition_run(run_id, RunStatus.CANCELLED, reason="evaluate run cancelled before execution")
    if run.status == RunStatus.RUNNING:
        cancelling = store.transition_run(run_id, RunStatus.CANCELLING, reason="evaluate run cancellation requested")
        worker = request.app.state.evaluate_worker
        if worker is not None:
            worker.request_cancel(run_id)
        return cancelling
    if run.status == RunStatus.CANCELLING:
        return run
    raise ProblemDetailsException(
        status=409,
        title="evaluate run cannot be cancelled",
        detail=f"run is already terminal with status '{run.status.value}'",
        code="invalid_state_transition",
    )


@router.post("/runs/{run_id}/cases/{case_id}:retry")
async def retry_failed_evaluate_case(
    run_id: str,
    case_id: str,
    request: Request,
    background_tasks: BackgroundTasks,
) -> dict[str, Any]:
    worker = request.app.state.evaluate_worker
    if worker is None:
        raise ProblemDetailsException(
            status=503,
            title="evaluate runtime unavailable",
            detail="configure an Evaluate RunCase executor before retrying a benchmark case",
            code="provider_unavailable",
        )
    try:
        retry = request.app.state.run_store.retry_failed_case(run_id, case_id)
    except RunStoreError as exc:
        status = 404 if str(exc).startswith(("run not found:", "run case not found:")) else 409
        raise ProblemDetailsException(
            status=status,
            title="Evaluate RunCase cannot be retried",
            detail=str(exc),
            code="retry_not_allowed" if status == 409 else "run_not_found",
        ) from exc
    background_tasks.add_task(worker.execute_run, run_id)
    return {"run_id": run_id, "case": retry.model_dump(mode="json")}


@router.post("/runs/{run_id}:publish")
async def publish_evaluate_run(
    run_id: str,
    request: Request,
    payload: PublishEvaluateRunRequest | None = None,
) -> dict[str, Any]:
    service = request.app.state.result_publication_service
    if service is None:
        raise ProblemDetailsException(
            status=503,
            title="Prism publication unavailable",
            detail="configure a Prism result client before publishing Evaluate results",
            code="provider_unavailable",
        )
    try:
        target_state = (payload or PublishEvaluateRunRequest()).target_state
        publication = await service.publish(run_id, target_state=target_state)
    except PrismPublicationError as exc:
        status = 404 if str(exc).startswith("run not found:") else 422
        raise ProblemDetailsException(
            status=status,
            title="Evaluate results cannot be published",
            detail=str(exc),
            code="invalid_publication" if status == 422 else "run_not_found",
        ) from exc
    return publication.model_dump(mode="json")


@router.get("/runs/{run_id}/publication")
async def get_evaluate_publication(run_id: str, request: Request) -> dict[str, Any]:
    store = request.app.state.run_store
    if store.get_run(run_id) is None:
        raise ProblemDetailsException(
            status=404,
            title="evaluate run not found",
            detail=f"no evaluate run exists with id '{run_id}'",
            code="run_not_found",
        )
    publication = store.get_latest_publication(run_id)
    if publication is None:
        raise ProblemDetailsException(
            status=404,
            title="result publication not found",
            detail="this Evaluate run has not been published to Prism",
            code="publication_not_found",
        )
    return publication.model_dump(mode="json")


@router.post("/runs/{run_id}/publications/{publication_id}:retry")
async def retry_evaluate_publication(run_id: str, publication_id: str, request: Request) -> dict[str, Any]:
    service = request.app.state.result_publication_service
    if service is None:
        raise ProblemDetailsException(
            status=503,
            title="Prism publication unavailable",
            detail="configure a Prism result client before publishing Evaluate results",
            code="provider_unavailable",
        )
    try:
        publication = await service.retry(run_id, publication_id)
    except PrismPublicationError as exc:
        raise ProblemDetailsException(
            status=404,
            title="result publication not found",
            detail=str(exc),
            code="publication_not_found",
        ) from exc
    except PublicationConflictError as exc:
        raise ProblemDetailsException(
            status=409,
            title="result publication cannot be retried",
            detail=str(exc),
            code="publication_retry_conflict",
        ) from exc
    return publication.model_dump(mode="json")


@router.post("/runs", response_model=Run)
async def create_evaluate_run(
    payload: EvaluateRunRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
) -> Run:
    worker = request.app.state.evaluate_worker
    if worker is None:
        raise ProblemDetailsException(
            status=503,
            title="evaluate runtime unavailable",
            detail="configure an Evaluate RunCase executor before starting a benchmark",
            code="provider_unavailable",
        )
    guides, workloads = _payload(payload, request.app.state.workload_catalog)
    try:
        _validate_registered_guides(request, guides)
        _validate_deployment_inputs(request, guides)
        request_hash = stable_hash(payload.model_dump(mode="json"))
        if idempotency_key:
            existing = request.app.state.run_store.get_idempotent_run("evaluate-run", idempotency_key, request_hash)
            if existing is not None:
                return existing
        run = service.create_run(
            store=request.app.state.run_store,
            name=payload.name,
            guides=guides,
            workloads=workloads,
            cluster_id=payload.cluster_id,
            provenance=payload.provenance,
            created_by="evaluate-api",
            run_type=RunType.SUITE,
        )
        run = request.app.state.run_store.transition_run(
            run.id,
            RunStatus.QUEUED,
            reason="evaluate run accepted",
        )
        if idempotency_key:
            request.app.state.run_store.record_idempotent_run("evaluate-run", idempotency_key, request_hash, run.id)
        background_tasks.add_task(worker.execute_run, run.id)
        return run
    except (EvaluateValidationError, RunStoreError) as exc:
        raise ProblemDetailsException(
            status=409 if "Idempotency-Key" in str(exc) else 422,
            title="invalid evaluate request",
            detail=str(exc),
            code="idempotency_conflict" if "Idempotency-Key" in str(exc) else "constraint_violation",
        ) from exc
