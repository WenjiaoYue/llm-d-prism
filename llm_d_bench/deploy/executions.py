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

import json
from dataclasses import dataclass
from typing import Any

from llm_d_bench.deploy.application import deployment_run_manager
from llm_d_bench.deploy.contracts import DeploymentStatus

_store = deployment_run_manager.store


class DeploymentExecutionNotFoundError(Exception):
    """Raised when no deployment execution matches the requested id."""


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
        }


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
        else "vllm"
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
    return DeploymentExecutionContext(
        execution_id=execution.execution_id,
        run_id=run.id,
        case_id=case.id,
        status=execution.status.value,
        cluster_id=_optional_str(execution.provenance.get("cluster_server_id")),
        cluster_session_id=_optional_str(execution.provenance.get("cluster_session_id")),
        namespace=execution.namespace,
        name=serving["name"],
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
    )


def _optional_str(value: object | None) -> str | None:
    return str(value) if value else None


def list_execution_contexts(
    *,
    status: DeploymentStatus | None = None,
    cluster_id: str = "",
) -> list[DeploymentExecutionContext]:
    """List deployment executions without creating endpoint port-forwards."""
    contexts: list[DeploymentExecutionContext] = []
    for run in reversed(_store.list_runs()):
        if cluster_id and str(run.provenance.get("cluster_server_id") or "") != cluster_id:
            continue
        for case in run.cases:
            if not case.execution_id:
                continue
            execution = _store.get_execution(case.execution_id)
            if execution is None or (status is not None and execution.status != status):
                continue
            contexts.append(_context(run, case, execution))
    contexts.sort(key=lambda context: str(context.created_at or ""), reverse=True)
    return contexts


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


async def ensure_execution_endpoint(execution_id: str):
    """Ensure a host-reachable endpoint exists for a deployment execution.

    Reuses a healthy port-forward or rebuilds a dead one, then returns the
    resolved endpoint. Imported lazily so this module stays importable from the
    endpoint resolver itself.
    """
    from llm_d_bench.deploy.endpoint import resolve_deployment_endpoint

    context = get_execution_context(execution_id)
    return await resolve_deployment_endpoint(context.run_id, context.case_id)
