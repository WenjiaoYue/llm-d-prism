"""Use-case orchestration for cluster monitoring stack management."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

from llm_d_bench.monitoring import port_forward
from llm_d_bench.monitoring.kubernetes import CommandRunner

from .discovery import discover_cluster_stack
from .repo import repo_root
from .errors import ClusterStackError
from .models import (
    ClusterStackInstallRequest,
    ClusterStackLinksResponse,
    ClusterStackOperationResponse,
    ClusterStackPreflightResponse,
    ClusterStackStatusResponse,
    ObservabilityLink,
    PreflightCheck,
)
from .operations import ClusterStackOperationManager

_NAMESPACE = re.compile(r"^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$")
runner = CommandRunner()
operations = ClusterStackOperationManager()


def validate_namespace(value: str) -> str:
    if len(value) > 63 or not _NAMESPACE.fullmatch(value):
        raise ValueError("namespace must be a valid Kubernetes DNS label")
    return value


async def installer_path() -> Path | None:
    root = await repo_root()
    if root is None:
        return None
    path = (root / "guides/recipes/observability/install-prometheus-grafana.sh").resolve()
    if not path.is_relative_to(root):
        return None
    return path


async def dashboards_dir() -> Path | None:
    root = await repo_root()
    if root is None:
        return None
    path = (root / "guides/recipes/observability/grafana/dashboards").resolve()
    if not path.is_relative_to(root):
        return None
    return path


async def expected_dashboard_names() -> list[str]:
    path = await dashboards_dir()
    if path is None or not path.is_dir():
        return []
    return sorted(entry.stem for entry in path.glob("*.json"))


async def get_status(namespace: str) -> ClusterStackStatusResponse:
    namespace = validate_namespace(namespace)
    snapshot = await discover_cluster_stack(
        namespace, runner, expected_dashboards=await expected_dashboard_names()
    )
    active = operations.active_id(snapshot.cluster.context, namespace)
    if active:
        snapshot.active_operation_id = active
        if snapshot.status not in {"unsupported", "unreachable"}:
            snapshot.status = "installing"
            snapshot.message = "Monitoring stack installation is in progress"
    return snapshot


async def verify_status(namespace: str) -> ClusterStackStatusResponse:
    """Read status without overlaying the operation currently being verified."""
    return await discover_cluster_stack(
        validate_namespace(namespace), runner, expected_dashboards=await expected_dashboard_names()
    )


async def preflight(request: ClusterStackInstallRequest) -> ClusterStackPreflightResponse:
    path = await installer_path()
    kubectl_available = runner.executable("kubectl") is not None
    helm_available = runner.executable("helm") is not None
    installer_available = path is not None and path.is_file() and os.access(path, os.X_OK)
    checks = [
        PreflightCheck(
            name="kubectl",
            passed=kubectl_available,
            message="kubectl is available" if kubectl_available else "kubectl is not installed",
        ),
        PreflightCheck(
            name="helm",
            passed=helm_available,
            message="helm is available" if helm_available else "helm is not installed",
        ),
        PreflightCheck(
            name="installer",
            passed=installer_available,
            message="llm-d monitoring installer is available"
            if installer_available
            else "LLM_D_REPO_ROOT does not contain the monitoring installer",
        ),
    ]
    if not all(check.passed for check in checks[:2]):
        return ClusterStackPreflightResponse(allowed=False, status="unknown", checks=checks)
    try:
        snapshot = await get_status(request.namespace)
    except ClusterStackError as error:
        checks.append(PreflightCheck(name="cluster", passed=False, message=error.message))
        return ClusterStackPreflightResponse(allowed=False, status="unreachable", checks=checks)
    checks.append(
        PreflightCheck(
            name="cluster",
            passed=snapshot.cluster.reachable,
            message=snapshot.message if not snapshot.cluster.reachable else "Kubernetes cluster is reachable",
        )
    )
    status_allowed = snapshot.status == "absent"
    checks.append(
        PreflightCheck(
            name="stack_state",
            passed=status_allowed,
            message=(
                "Monitoring stack can be installed"
                if status_allowed
                else f"Current stack status is {snapshot.status}"
            ),
        )
    )
    warnings = []
    if request.mode == "individual":
        warnings.append("Workload namespaces must be labeled for this individual monitoring stack")
    command = [str(path), "--namespace", request.namespace] if path is not None else []
    if request.mode == "individual":
        command.append("--individual")
    if request.enable_tls:
        command.append("--enable-tls")
    return ClusterStackPreflightResponse(
        allowed=all(check.passed for check in checks),
        status=snapshot.status,
        checks=checks,
        warnings=warnings,
        command_preview=command,
    )


async def install(
    request: ClusterStackInstallRequest,
    *,
    idempotency_key: str | None,
) -> ClusterStackOperationResponse:
    result = await preflight(request)
    if not result.allowed:
        if result.status == "ready":
            raise ClusterStackError("ALREADY_INSTALLED", "Monitoring stack is already installed", status_code=409)
        if result.status == "degraded":
            raise ClusterStackError(
                "RESIDUAL_RESOURCES_FOUND",
                "Monitoring resources already exist and require manual repair",
                status_code=409,
            )
        raise ClusterStackError("PREFLIGHT_FAILED", "Monitoring installation preflight failed", status_code=400)
    snapshot = await get_status(request.namespace)
    script = await installer_path()
    if script is None:
        raise ClusterStackError("PREFLIGHT_FAILED", "llm-d monitoring installer is unavailable", status_code=400)
    try:
        return await operations.create(
            request,
            context=snapshot.cluster.context,
            script=script,
            verifier=verify_status,
            idempotency_key=idempotency_key,
        )
    except RuntimeError as error:
        raise ClusterStackError(
            "INSTALLATION_IN_PROGRESS",
            f"Monitoring installation {error} is already in progress",
            retryable=True,
            status_code=409,
        ) from error


def get_operation(operation_id: str) -> ClusterStackOperationResponse:
    if not re.fullmatch(r"[0-9a-f]{32}", operation_id):
        raise ClusterStackError("OPERATION_NOT_FOUND", "Monitoring operation was not found", status_code=404)
    operation = operations.get(operation_id)
    if operation is None:
        raise ClusterStackError("OPERATION_NOT_FOUND", "Monitoring operation was not found", status_code=404)
    return operation


_PROMETHEUS_PORT = 9090
_GRAFANA_PORT = 80


def _service_name(item: dict) -> str:
    return str((item.get("metadata") or {}).get("name") or "").lower()


def _service_port(item: dict, default: int) -> int:
    ports = (item.get("spec") or {}).get("ports") or []
    if not ports:
        return default
    for port in ports:
        if int(port.get("port", 0) or 0) == default:
            return default
    return int(ports[0].get("port", default) or default)


def _find_service(items: list[dict], predicate) -> dict | None:
    for item in items:
        if predicate(_service_name(item)):
            return item
    return None


async def get_links(namespace: str) -> ClusterStackLinksResponse:
    """Discover Prometheus/Grafana in the Cluster infrastructure stack and open tunnels."""
    namespace = validate_namespace(namespace)
    result = await runner.run(["kubectl", "get", "services", "-n", namespace, "-o", "json"])
    services = json.loads(result.stdout or "{}").get("items", []) if result.returncode == 0 else []

    targets = (
        ("prometheus", lambda name: name.endswith("-prometheus"), "Prometheus", _PROMETHEUS_PORT),
        ("grafana", lambda name: name.endswith("-grafana"), "Grafana", _GRAFANA_PORT),
    )
    links: list[ObservabilityLink] = []
    for kind, predicate, label, default_port in targets:
        item = _find_service(services, predicate)
        if item is None:
            links.append(
                ObservabilityLink(
                    kind=kind,
                    label=label,
                    available=False,
                    message=f"No {label} service found in namespace {namespace}",
                )
            )
            continue
        service = _service_name(item)
        port = _service_port(item, default_port)
        try:
            local_port = await port_forward.ensure(namespace, service, port)
            links.append(
                ObservabilityLink(
                    kind=kind,
                    label=label,
                    available=True,
                    service=service,
                    namespace=namespace,
                    port=port,
                    local_port=local_port,
                )
            )
        except port_forward.PortForwardError as error:
            links.append(
                ObservabilityLink(
                    kind=kind,
                    label=label,
                    available=False,
                    service=service,
                    namespace=namespace,
                    port=port,
                    message=str(error),
                )
            )
    return ClusterStackLinksResponse(namespace=namespace, links=links)
