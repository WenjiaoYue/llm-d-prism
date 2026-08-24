"""Use-case orchestration for accelerator observability management."""

from __future__ import annotations

import json
import os
import re

from llm_d_bench.monitoring.cluster_stack import service as cluster_stack_service
from llm_d_bench.monitoring.kubernetes import CommandRunner
from llm_d_bench.monitoring import port_forward

from .errors import AcceleratorError
from .models import (
    AcceleratorCapabilitiesResponse,
    AcceleratorInstallRequest,
    AcceleratorLinksResponse,
    AcceleratorOperationResponse,
    AcceleratorPreflightResponse,
    AcceleratorStatusResponse,
    GpuAccess,
    ObservabilityLink,
)
from .operations import AcceleratorOperationManager
from .registry import capabilities as registry_capabilities
from .registry import get_provider

_NAMESPACE = re.compile(r"^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$")
_DEFAULT_MONITORING_NAMESPACE = "llm-d-monitoring"
_DEFAULT_MONITORING_RELEASE = "llmd"

runner = CommandRunner()
operations = AcceleratorOperationManager()


def validate_namespace(value: str) -> str:
    if len(value) > 63 or not _NAMESPACE.fullmatch(value):
        raise ValueError("namespace must be a valid Kubernetes DNS label")
    return value


def monitoring_namespace() -> str:
    return os.getenv("ACCELERATOR_MONITORING_NAMESPACE", _DEFAULT_MONITORING_NAMESPACE)


def monitoring_release() -> str:
    return os.getenv("ACCELERATOR_MONITORING_RELEASE", _DEFAULT_MONITORING_RELEASE)


async def _monitoring_snapshot():
    return await cluster_stack_service.get_status(monitoring_namespace())


def capabilities() -> AcceleratorCapabilitiesResponse:
    return registry_capabilities()


async def get_status(
    accelerator: str, namespace: str, access_mode: GpuAccess | None = None
) -> AcceleratorStatusResponse:
    provider = get_provider(accelerator)
    namespace = validate_namespace(namespace)
    snapshot = await provider.discover_status(
        namespace, runner, access_mode=access_mode, monitoring_namespace=monitoring_namespace()
    )
    active = operations.active_id(snapshot.context, namespace)
    if active:
        snapshot.active_operation_id = active
        if snapshot.status not in {"unsupported", "unreachable"}:
            snapshot.status = "installing"
            snapshot.message = "Accelerator observability installation is in progress"
    return snapshot


async def verify_status(
    accelerator: str, namespace: str, access_mode: GpuAccess | None = None
) -> AcceleratorStatusResponse:
    """Read status without overlaying the operation currently being verified."""
    provider = get_provider(accelerator)
    return await provider.discover_status(
        validate_namespace(namespace),
        runner,
        access_mode=access_mode,
        monitoring_namespace=monitoring_namespace(),
    )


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


def _slugify(title: str) -> str:
    """Approximate Grafana's URL slug for a dashboard title."""
    return re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")


async def _grafana_dashboard_path(namespace: str, runner: CommandRunner) -> str | None:
    """Resolve the xpumd Grafana dashboard deep-link from its labelled ConfigMap.

    The uid is discovered from the deployed dashboard ConfigMap (``dashboard.json``)
    rather than hard-coded, so it tracks the installed chart version.
    """
    result = await runner.run(
        ["kubectl", "get", "configmaps", "-n", namespace, "-l", "grafana_dashboard=1", "-o", "json"]
    )
    items = (json.loads(result.stdout or "{}").get("items") or []) if result.returncode == 0 else []
    candidates = [
        item for item in items if "xpumd" in _service_name(item) or "intel" in _service_name(item)
    ]
    for item in candidates:
        for raw in (item.get("data") or {}).values():
            try:
                dashboard = json.loads(raw) if isinstance(raw, str) else raw
            except (json.JSONDecodeError, TypeError):
                continue
            if not isinstance(dashboard, dict):
                continue
            uid = dashboard.get("uid")
            if not uid:
                continue
            title = dashboard.get("title")
            slug = _slugify(str(title)) if title else ""
            return f"/d/{uid}/{slug}" if slug else f"/d/{uid}"
    return None


async def get_links(accelerator: str) -> AcceleratorLinksResponse:
    """Discover Prometheus/Grafana in the Cluster infrastructure stack and open tunnels."""
    get_provider(accelerator)  # validate the accelerator exists
    namespace = monitoring_namespace()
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
            dashboard_path = (
                await _grafana_dashboard_path(namespace, runner) if kind == "grafana" else None
            )
            links.append(
                ObservabilityLink(
                    kind=kind,
                    label=label,
                    available=True,
                    service=service,
                    namespace=namespace,
                    port=port,
                    local_port=local_port,
                    dashboard_path=dashboard_path,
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
    return AcceleratorLinksResponse(accelerator=accelerator, links=links)


async def preflight(request: AcceleratorInstallRequest) -> AcceleratorPreflightResponse:
    provider = get_provider(request.accelerator)
    monitoring_snapshot = await _monitoring_snapshot()
    return await provider.preflight(request, runner, monitoring_status=monitoring_snapshot)


async def _ensure_dra_namespace(namespace: str) -> None:
    result = await runner.run(["kubectl", "get", "namespace", namespace, "-o", "name"])
    if result.returncode != 0:
        create = await runner.run(["kubectl", "create", "namespace", namespace])
        if create.returncode != 0 and "already exists" not in (create.stdout + create.stderr).lower():
            raise AcceleratorError(
                "NAMESPACE_CREATE_FAILED",
                f"Unable to create namespace {namespace}: {create.stderr.strip()}",
                retryable=True,
                status_code=502,
            )
    label = await runner.run(
        ["kubectl", "label", "namespace", namespace, "resource.kubernetes.io/admin-access=true", "--overwrite"]
    )
    if label.returncode != 0:
        raise AcceleratorError(
            "NAMESPACE_LABEL_FAILED",
            f"Unable to label namespace {namespace}: {label.stderr.strip()}",
            retryable=True,
            status_code=502,
        )


async def install(
    request: AcceleratorInstallRequest,
    *,
    idempotency_key: str | None,
) -> AcceleratorOperationResponse:
    provider = get_provider(request.accelerator)
    result = await preflight(request)
    if not result.allowed:
        raise AcceleratorError(
            "PREFLIGHT_FAILED", "Accelerator observability installation preflight failed", status_code=400
        )
    snapshot = await verify_status(request.accelerator, request.namespace, request.access_mode)
    monitoring_snapshot = await _monitoring_snapshot()
    namespace = monitoring_snapshot.namespace if monitoring_snapshot else monitoring_namespace()
    release = (
        monitoring_snapshot.release.name
        if monitoring_snapshot and monitoring_snapshot.release
        else monitoring_release()
    )
    if request.access_mode == "dra":
        await _ensure_dra_namespace(request.namespace)
    argv = provider.install_argv(request, monitoring_namespace=namespace, monitoring_release=release)
    try:
        return await operations.create(
            request,
            context=snapshot.context,
            argv=argv,
            verifier=lambda ns: verify_status(request.accelerator, ns, request.access_mode),
            idempotency_key=idempotency_key,
        )
    except RuntimeError as error:
        raise AcceleratorError(
            "INSTALLATION_IN_PROGRESS",
            f"Accelerator observability installation {error} is already in progress",
            retryable=True,
            status_code=409,
        ) from error


def get_operation(operation_id: str) -> AcceleratorOperationResponse:
    if not re.fullmatch(r"[0-9a-f]{32}", operation_id):
        raise AcceleratorError(
            "OPERATION_NOT_FOUND", "Accelerator observability operation was not found", status_code=404
        )
    operation = operations.get(operation_id)
    if operation is None:
        raise AcceleratorError(
            "OPERATION_NOT_FOUND", "Accelerator observability operation was not found", status_code=404
        )
    return operation
