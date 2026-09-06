"""Execution-scoped view of Deploy-owned deployments.

``execution_id`` is the only deployment identifier Deploy exposes to other
modules. Simulation, Monitoring, and the frontend reference a deployment solely
by that id; the ``run_id``/``case_id`` pair stays inside Deploy where it belongs
to run orchestration and audit.

This module owns the reverse lookup from an execution to its owning run/case and
the projection of a deployment into the facts other modules need (namespace,
cluster, endpoints, serving metadata).
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Any

from llm_d_bench.deploy.application import deployment_run_manager
from llm_d_bench.deploy.contracts import (
    DeploymentMetadata,
    DeploymentMetadataUpdateRequest,
    DeploymentStatus,
)
from llm_d_bench.deploy.runtime.composition import RuntimeConfigurationError
from llm_d_bench.deploy.usage import active_usage_reason

_store = deployment_run_manager.store
# Serializes user-driven mutations of one deployment so a metadata edit and a
# delete never interleave their read-modify-write cycles.
_execution_locks: dict[str, asyncio.Lock] = {}


class DeploymentExecutionNotFoundError(Exception):
    """Raised when no deployment execution matches the requested id."""


class DeploymentExecutionConflictError(Exception):
    """Raised when a deployment cannot be changed in its current state."""

    def __init__(self, message: str, code: str = "deployment_conflict") -> None:
        super().__init__(message)
        self.code = code


def _execution_lock(execution_id: str) -> asyncio.Lock:
    lock = _execution_locks.get(execution_id)
    if lock is None:
        lock = asyncio.Lock()
        _execution_locks[execution_id] = lock
    return lock


@dataclass(frozen=True)
class DeploymentExecutionContext:
    """Deployment facts other modules may consume, keyed by ``execution_id``.

    ``run_id`` and ``case_id`` are carried for Deploy-internal callers only and
    are deliberately excluded from the HTTP projection.
    """

    execution_id: str
    run_id: str
    case_id: str
    status: str
    cluster_id: str | None
    cluster_session_id: str | None
    namespace: str | None
    name: str | None
    display_name: str
    description: str
    model: str | None
    backend: str | None
    guide: str | None
    endpoint: str | None
    forwarded_endpoint: str | None
    replicas: int | None
    tensor_parallel_size: int | None
    image: str | None
    preserve_deployment: bool
    created_at: Any
    updated_at: Any = None

    def api_payload(self) -> dict[str, Any]:
        """Project the execution for HTTP clients without leaking run/case ids."""
        created_at = self.created_at
        return {
            "execution_id": self.execution_id,
            "status": self.status,
            "cluster_id": self.cluster_id,
            "cluster_session_id": self.cluster_session_id,
            "namespace": self.namespace,
            "name": self.name,
            "display_name": self.display_name,
            "description": self.description,
            "model": self.model,
            "backend": self.backend,
            "guide": self.guide,
            "endpoint": self.endpoint,
            "forwarded_endpoint": self.forwarded_endpoint,
            "replicas": self.replicas,
            "tensor_parallel_size": self.tensor_parallel_size,
            "image": self.image,
            "preserve_deployment": self.preserve_deployment,
            "created_at": created_at.isoformat() if hasattr(created_at, "isoformat") else created_at,
            "updated_at": _isoformat(self.updated_at),
        }

    def search_haystack(self) -> str:
        """Lower-cased text a deployment can be searched by."""
        return " ".join(
            value.lower()
            for value in (
                self.execution_id,
                self.display_name,
                self.description,
                self.name,
                self.model,
                self.namespace,
                self.guide,
                self.backend,
                self.status,
            )
            if value
        )


def _isoformat(value: Any) -> Any:
    return value.isoformat() if hasattr(value, "isoformat") else value


def serving_metadata(case, execution) -> dict[str, Any]:
    """Read serving details out of a case's rendered configuration artifact.

    Shared by the execution projection and the deployment payloads returned by
    the run/case routes so a deployment reports the same serving facts wherever
    it is observed.
    """
    content: Any = {}
    if case and case.create_request.configuration_artifacts:
        try:
            content = json.loads(case.create_request.configuration_artifacts[0].content or "{}")
        except json.JSONDecodeError:
            content = {}
    model = content.get("model") if isinstance(content, dict) else {}
    decode = content.get("decode") if isinstance(content, dict) else {}
    runtime = content.get("runtime") if isinstance(content, dict) else {}
    manifest_ref = str(execution.artifact.manifest_ref or "") if execution else ""
    provider_ref = case.provider_ref if case else ""
    policy = case.create_request.deployment_policy.value if case else {}
    deployment_name = str((policy or {}).get("deployment_name") or "") or provider_ref
    backend = (
        "sglang"
        if "sglang" in manifest_ref or "sglang" in provider_ref
        else "vLLM"
        if "vllm" in manifest_ref or provider_ref == "optimized-baseline"
        else None
    )
    return {
        "name": deployment_name or None,
        "guide": provider_ref or None,
        "backend": backend,
        "model_name": model.get("name") if isinstance(model, dict) else None,
        "replicas": decode.get("replicaCount") if isinstance(decode, dict) else None,
        "tensor_parallel_size": decode.get("tensorParallelSize") if isinstance(decode, dict) else None,
        "image": runtime.get("image") if isinstance(runtime, dict) else None,
    }


def _context(run, case, execution) -> DeploymentExecutionContext:
    serving = serving_metadata(case, execution)
    metadata = getattr(execution, "metadata", None) or DeploymentMetadata()
    return DeploymentExecutionContext(
        execution_id=execution.execution_id,
        run_id=run.id,
        case_id=case.id,
        status=execution.status.value,
        cluster_id=_optional_str(execution.provenance.get("cluster_server_id")),
        cluster_session_id=_optional_str(execution.provenance.get("cluster_session_id")),
        namespace=execution.namespace,
        name=serving["name"],
        display_name=metadata.display_name,
        description=metadata.description,
        model=serving["model_name"],
        backend=serving["backend"],
        guide=serving["guide"],
        endpoint=execution.endpoint.url if execution.endpoint else None,
        forwarded_endpoint=execution.forwarded_endpoint,
        replicas=serving["replicas"],
        tensor_parallel_size=serving["tensor_parallel_size"],
        image=serving["image"],
        preserve_deployment=bool(execution.provenance.get("preserve_deployment")),
        created_at=getattr(execution, "created_at", None) or getattr(run, "created_at", None),
        updated_at=getattr(execution, "updated_at", None),
    )


def _optional_str(value: object | None) -> str | None:
    return str(value) if value else None


def list_execution_contexts(
    *,
    status: DeploymentStatus | None = None,
    statuses: list[DeploymentStatus] | None = None,
    cluster_id: str = "",
    query: str = "",
    limit: int | None = None,
) -> list[DeploymentExecutionContext]:
    """List deployment executions without creating endpoint port-forwards."""
    wanted = {item for item in (statuses or []) if item is not None}
    if status is not None:
        wanted.add(status)
    needle = query.strip().lower()
    contexts: list[DeploymentExecutionContext] = []
    for run in reversed(_store.list_runs()):
        if cluster_id and str(run.provenance.get("cluster_server_id") or "") != cluster_id:
            continue
        for case in run.cases:
            if not case.execution_id:
                continue
            execution = _store.get_execution(case.execution_id)
            if execution is None or (wanted and execution.status not in wanted):
                continue
            context = _context(run, case, execution)
            if needle and needle not in context.search_haystack():
                continue
            contexts.append(context)
    contexts.sort(key=lambda context: context.execution_id)
    contexts.sort(key=lambda context: str(context.created_at or ""), reverse=True)
    return contexts[:limit] if limit is not None else contexts


def find_execution_context(execution_id: str) -> DeploymentExecutionContext | None:
    """Resolve one deployment execution and its owning run/case."""
    execution = _store.get_execution(execution_id)
    if execution is None:
        return None
    for run in reversed(_store.list_runs()):
        for case in run.cases:
            if case.execution_id == execution_id:
                return _context(run, case, execution)
    return None


def resolve_legacy_execution_id(run_id: str | None, case_id: str | None) -> str | None:
    """Translate a historical ``run_id``/``case_id`` pair into an execution id.

    Only for reading records persisted before ``execution_id`` became the sole
    cross-module deployment reference.
    """
    if not run_id or not case_id:
        return None
    case = _store.get_case(run_id, case_id)
    return case.execution_id if case else None


_TERMINAL_STATUSES = {DeploymentStatus.CLEANED, DeploymentStatus.CLEANED_UP}


def list_storage_volume_usage(volume_id: str) -> list[str]:
    """Return execution ids of non-terminal executions referencing a storage volume.

    Used by the Storage module to reject deleting a volume that is still
    mounted by a deployment. This is a read-only cross-module query (the
    inverse of ``deploy.usage``'s probe registry: here Storage queries Deploy
    directly since Deploy already depends on Storage for mount resolution).
    """
    matches: list[str] = []
    for run in _store.list_runs():
        for case in run.cases:
            if not case.execution_id:
                continue
            execution = _store.get_execution(case.execution_id)
            if execution is None or execution.status in _TERMINAL_STATUSES:
                continue
            runtime = _case_runtime(case)
            if str(runtime.get("storageVolumeId") or "") == volume_id:
                matches.append(case.execution_id)
    return matches


def _case_runtime(case) -> dict[str, Any]:
    if not case.create_request.configuration_artifacts:
        return {}
    try:
        content = json.loads(case.create_request.configuration_artifacts[0].content or "{}")
    except json.JSONDecodeError:
        return {}
    runtime = content.get("runtime") if isinstance(content, dict) else None
    return runtime if isinstance(runtime, dict) else {}


def get_execution_context(execution_id: str) -> DeploymentExecutionContext:
    """Resolve a deployment execution or raise :class:`DeploymentExecutionNotFoundError`.

    This is the supported entry point for other backend modules (Monitoring,
    Simulation) that need deployment facts. Callers must not read the Deploy run
    store directly.
    """
    context = find_execution_context(execution_id)
    if context is None:
        raise DeploymentExecutionNotFoundError(f"deployment execution not found: {execution_id}")
    return context


async def update_execution_metadata(
    execution_id: str, request: DeploymentMetadataUpdateRequest
) -> DeploymentExecutionContext:
    """Edit only a deployment's descriptive metadata.

    Runtime facts (model, namespace, image, topology, endpoint, cluster, status)
    are produced by Deploy and stay immutable here.
    """
    async with _execution_lock(execution_id):
        get_execution_context(execution_id)
        _store.update_execution_metadata(execution_id, request)
        return get_execution_context(execution_id)


async def delete_execution(execution_id: str, *, delete_namespace: bool = True) -> None:
    """Remove a deployment's Prism records, optionally cleaning its cluster resources first.

    A deployment still used by another module is never destroyed, and cleanup
    failures keep the records so the delete can be retried. When
    ``delete_namespace`` is false, the Kubernetes namespace and its workloads
    are left running and only Prism's own records are dropped.
    """
    async with _execution_lock(execution_id):
        context = get_execution_context(execution_id)
        reason = active_usage_reason(execution_id)
        if reason:
            raise DeploymentExecutionConflictError(reason, code="deployment_in_use")
        try:
            worker = deployment_run_manager.worker_for_run(context.run_id)
            await worker.delete_case_execution(
                context.run_id, context.case_id, delete_namespace=delete_namespace
            )
        except RuntimeConfigurationError as error:
            raise DeploymentExecutionConflictError(
                f"deployment runtime is unavailable, so cluster resources cannot be cleaned: {error}",
                code="deployment_runtime_unavailable",
            ) from error
        except ValueError as error:
            raise DeploymentExecutionConflictError(str(error)) from error
    _execution_locks.pop(execution_id, None)


async def ensure_execution_endpoint(execution_id: str):
    """Ensure a host-reachable endpoint exists for a deployment execution.

    Reuses a healthy port-forward or rebuilds a dead one, then returns the
    resolved endpoint. Imported lazily so this module stays importable from the
    endpoint resolver itself.
    """
    from llm_d_bench.deploy.endpoint import resolve_deployment_endpoint

    context = get_execution_context(execution_id)
    return await resolve_deployment_endpoint(context.run_id, context.case_id)
