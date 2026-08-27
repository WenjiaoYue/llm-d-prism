"""Cluster management and Kubernetes overview orchestration."""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
from pathlib import Path
from typing import Any
from uuid import uuid4

import yaml

from llm_d_bench.cluster import registry, sessions
from llm_d_bench.cluster.errors import ClusterOverviewError
from llm_d_bench.cluster.settings import cluster_settings
from llm_d_bench.utils.shell import CommandResult, run_sync


def _int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _coalesce_number(*values: Any) -> int:
    for value in values:
        number = _int(value, default=0)
        if number:
            return number
    return 0


async def run_kubectl(args: list[str], kubeconfig: Path | None = None, timeout: int = 30) -> CommandResult:
    """Run ``kubectl`` against the given kubeconfig (or the ambient context)."""
    argv = ["kubectl"]
    if kubeconfig is not None:
        argv += ["--kubeconfig", str(kubeconfig)]
    argv += args
    return await asyncio.to_thread(run_sync, argv, timeout=timeout)


async def cluster_is_ready(cluster: registry.Cluster) -> bool:
    """Probe a cluster's API server to determine whether it is reachable/ready."""
    kubeconfig = registry.kubeconfig_path(cluster.id)
    if not kubeconfig.is_file():
        return False
    try:
        result = await run_kubectl(["get", "--raw=/readyz"], kubeconfig, timeout=5)
    except (FileNotFoundError, TimeoutError):
        return False
    return result.returncode == 0 and "ok" in (result.stdout or "").lower()


def json_output(result: CommandResult, label: str) -> Any:
    if result.returncode != 0:
        raise ClusterOverviewError(f"{label}: {result.stderr or result.stdout or 'command failed'}")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise ClusterOverviewError(f"{label} returned invalid JSON") from None


def namespace_summary(namespaces: list[Any], deployments: list[Any]) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for namespace in namespaces:
        name = str((namespace.get("metadata") or {}).get("name") or "unknown")
        items = [item for item in deployments if (item.get("metadata") or {}).get("namespace") == name]
        ready = sum(_int((item.get("status") or {}).get("readyReplicas")) for item in items)
        result.append(
            {
                "name": name,
                "deployments": [
                    {
                        "name": str((item.get("metadata") or {}).get("name") or "unknown"),
                        "desired": _int((item.get("spec") or {}).get("replicas")),
                        "ready": _int((item.get("status") or {}).get("readyReplicas")),
                        "available": _int((item.get("status") or {}).get("availableReplicas")),
                    }
                    for item in items
                ],
                "ready": ready,
            }
        )
    return result


def component_status(resources: list[Any]) -> dict[str, Any]:
    items: list[Any] = []
    for resource in resources:
        if isinstance(resource, dict) and isinstance(resource.get("items"), list):
            items.extend(resource["items"])
        else:
            items.append(resource)

    def matching(predicate: Any) -> list[Any]:
        return [item for item in items if predicate(item)]

    def summarize(matches: list[Any]) -> dict[str, Any]:
        desired = sum(
            _coalesce_number(
                (item.get("status") or {}).get("desiredNumberScheduled"),
                (item.get("spec") or {}).get("replicas"),
            )
            for item in matches
        )
        ready = sum(
            _coalesce_number(
                (item.get("status") or {}).get("numberReady"),
                (item.get("status") or {}).get("readyReplicas"),
            )
            for item in matches
        )
        if not matches:
            status = "missing"
        elif desired == 0 or ready >= desired:
            status = "ready"
        else:
            status = "progressing"
        return {"installed": len(matches) > 0, "ready": ready, "desired": desired, "status": status}

    intel_pattern = re.compile(r"intel.*(gpu|device|resource).*plugin|intel-gpu-resource-driver", re.IGNORECASE)
    monitoring_pattern = re.compile(r"prometheus|grafana|alertmanager", re.IGNORECASE)

    def is_intel_plugin(item: Any) -> bool:
        name = str((item.get("metadata") or {}).get("name") or "")
        namespace = str((item.get("metadata") or {}).get("namespace") or "")
        return bool(intel_pattern.search(f"{namespace}/{name}"))

    def is_monitoring(item: Any) -> bool:
        name = str((item.get("metadata") or {}).get("name") or "")
        namespace = str((item.get("metadata") or {}).get("namespace") or "")
        return namespace == "llm-d-monitoring" and bool(monitoring_pattern.search(name))

    return {
        "intelDevicePlugin": summarize(matching(is_intel_plugin)),
        "monitoring": summarize(matching(is_monitoring)),
    }


# --- Cluster registry orchestration ---


def list_clusters() -> list[registry.Cluster]:
    return registry.list_clusters()


def delete_cluster(cluster_id: str) -> None:
    """Delete a cluster and any deploy session registered against it."""
    registry.require_cluster(cluster_id)
    sessions.close_session_for_server(cluster_id)
    registry.delete_cluster(cluster_id)


def create_cluster(name: str, description: str, kubeconfig_text: str) -> tuple[registry.Cluster, sessions.ClusterSession]:
    clean_name = name.strip()
    clean_description = description.strip()
    if not clean_name:
        raise ClusterOverviewError("Cluster name is required", status_code=422, code="invalid_cluster_name")
    if not kubeconfig_text.strip():
        raise ClusterOverviewError("A kubeconfig file is required", status_code=422, code="invalid_kubeconfig")
    try:
        parsed = yaml.safe_load(kubeconfig_text)
    except yaml.YAMLError as error:
        raise ClusterOverviewError(
            f"Uploaded kubeconfig is not valid YAML: {error}", status_code=422, code="invalid_kubeconfig"
        ) from None
    if not isinstance(parsed, dict):
        raise ClusterOverviewError(
            "Uploaded kubeconfig is not a valid kubeconfig", status_code=422, code="invalid_kubeconfig"
        )
    cluster = registry.create_cluster(clean_name, clean_description, kubeconfig_text)
    return cluster, _register_cluster_session(cluster)


def _register_cluster_session(cluster: registry.Cluster) -> sessions.ClusterSession:
    """Register a legacy cluster session so deploy/evaluate keep resolving kubeconfig."""
    sessions.close_session_for_server(cluster.id)
    source = registry.kubeconfig_path(cluster.id)
    if not source.is_file():
        raise ClusterOverviewError("Cluster kubeconfig is not readable", status_code=409, code="cluster_kubeconfig_missing")
    session_id = str(uuid4())
    destination = sessions.session_kubeconfig_path(session_id)
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    shutil.copyfile(source, destination)
    os.chmod(destination, 0o600)
    return sessions.register_session(cluster.id, destination, session_id)


def get_cluster_session(cluster_id: str) -> tuple[registry.Cluster, sessions.ClusterSession]:
    """Resolve a cluster and an active deploy session, registering one on demand."""
    cluster = registry.require_cluster(cluster_id)
    existing = sessions.get_session_for_server(cluster.id)
    if existing is not None and sessions.session_kubeconfig_path(existing.id).is_file():
        return cluster, existing
    return cluster, _register_cluster_session(cluster)


# --- Kubernetes overview ---


_INTEL_GPU_LABEL = "intel.feature.node.kubernetes.io/gpu"
_GPU_RESOURCE_PREFIX = "gpu.intel.com/"
_MEMORY_UNITS = {
    "Ki": 1024,
    "Mi": 1024**2,
    "Gi": 1024**3,
    "Ti": 1024**4,
    "Pi": 1024**5,
    "Ei": 1024**6,
    "K": 1000,
    "M": 1000**2,
    "G": 1000**3,
    "T": 1000**4,
    "P": 1000**5,
    "E": 1000**6,
}


def _cpu_cores(value: Any) -> float:
    """Parse a Kubernetes CPU quantity (e.g. "96" or "15500m") into core count."""
    if value is None:
        return 0.0
    text = str(value).strip()
    if not text:
        return 0.0
    if text.endswith("m"):
        try:
            return float(text[:-1]) / 1000.0
        except ValueError:
            return 0.0
    try:
        return float(text)
    except ValueError:
        return 0.0


def _memory_bytes(value: Any) -> int:
    """Parse a Kubernetes memory quantity (e.g. "192Gi", "1054604Ki", "67108864") into bytes."""
    if value is None:
        return 0
    text = str(value).strip()
    if not text:
        return 0
    for unit, multiplier in sorted(_MEMORY_UNITS.items(), key=lambda item: len(item[0]), reverse=True):
        if text.endswith(unit):
            try:
                return int(float(text[: -len(unit)]) * multiplier)
            except ValueError:
                return 0
    try:
        return int(float(text))
    except ValueError:
        return 0


def _gpu_count(capacity: dict[str, Any]) -> int:
    """Sum extended-resource GPU device counts (e.g. gpu.intel.com/xe: "8") on a node.

    ``gpu.intel.com/monitoring`` is a scheduling marker reserved for the
    monitoring workload, not a GPU device, so it is excluded.
    """
    total = 0
    for key, value in capacity.items():
        if key.startswith(_GPU_RESOURCE_PREFIX) and not key.endswith("/monitoring"):
            try:
                total += int(value)
            except (TypeError, ValueError):
                continue
    return total


def _node_summary(node: dict[str, Any]) -> dict[str, Any]:
    metadata = node.get("metadata") or {}
    labels = metadata.get("labels") or {}
    status = node.get("status") or {}
    node_info = status.get("nodeInfo") or {}
    conditions = status.get("conditions") or []
    capacity = status.get("capacity") or {}
    gpu_label = str(labels.get(_INTEL_GPU_LABEL) or "").lower() == "true"
    gpu_count = _gpu_count(capacity)
    return {
        "name": str(metadata.get("name") or "unknown"),
        "version": str(node_info.get("kubeletVersion") or "unknown"),
        "osImage": str(node_info.get("osImage") or "unknown"),
        "ready": any(condition.get("type") == "Ready" and condition.get("status") == "True" for condition in conditions),
        "cpu": _cpu_cores(capacity.get("cpu")),
        "memoryBytes": _memory_bytes(capacity.get("memory")),
        "gpu": gpu_label or gpu_count > 0,
        "gpuCount": gpu_count,
    }


def _active_gpu_allocations(pods: list[dict[str, Any]], resource_claims: list[dict[str, Any]]) -> int:
    """Count Intel GPUs reserved by active pods and allocated DRA claims."""
    pod_allocations = 0
    for pod in pods:
        if str((pod.get("status") or {}).get("phase") or "") in {"Succeeded", "Failed"}:
            continue
        spec = pod.get("spec") or {}
        for container in [*(spec.get("initContainers") or []), *(spec.get("containers") or [])]:
            resources = container.get("resources") or {}
            requests = resources.get("requests") or resources.get("limits") or {}
            pod_allocations += _gpu_count(requests)

    dra_allocations = 0
    for claim in resource_claims:
        results = (((claim.get("status") or {}).get("allocation") or {}).get("devices") or {}).get("results") or []
        dra_allocations += sum(
            1
            for result in results
            if "gpu.intel.com" in str(result.get("driver") or "").lower()
        )
    return pod_allocations + dra_allocations


def _hardware_summary(node_summaries: list[dict[str, Any]], allocated_gpu_count: int = 0) -> dict[str, Any]:
    """Aggregate per-node capacity into a cluster-level hardware summary."""
    gpu_count = sum(node.get("gpuCount") or 0 for node in node_summaries)
    allocated_gpu_count = min(gpu_count, max(0, allocated_gpu_count))
    available_gpu_count = max(0, gpu_count - allocated_gpu_count)
    configured_devices = [
        address.strip()
        for address in os.environ.get("PRISM_GPU_PCI_ALLOWLIST", "").split(",")
        if address.strip()
    ]
    configured_gpu_limit = len(dict.fromkeys(configured_devices)) or None
    return {
        "nodes": len(node_summaries),
        "cpuCores": round(sum(node.get("cpu") or 0.0 for node in node_summaries), 2),
        "memoryBytes": sum(node.get("memoryBytes") or 0 for node in node_summaries),
        "gpuNodes": sum(1 for node in node_summaries if node.get("gpu")),
        "gpuCount": gpu_count,
        "allocatedGpuCount": allocated_gpu_count,
        "availableGpuCount": available_gpu_count,
        "usableGpuCount": min(available_gpu_count, configured_gpu_limit) if configured_gpu_limit else available_gpu_count,
        "configuredGpuLimit": configured_gpu_limit,
    }


async def build_overview(cluster: registry.Cluster) -> dict[str, Any]:
    kubeconfig = registry.kubeconfig_path(cluster.id)
    if not kubeconfig.is_file():
        raise ClusterOverviewError("Cluster kubeconfig is not readable", status_code=409, code="cluster_kubeconfig_missing")
    nodes_result, namespaces_result, deployments_result, components_result, pods_result, claims_result = await asyncio.gather(
        run_kubectl(["get", "nodes", "-o", "json"], kubeconfig),
        run_kubectl(["get", "namespaces", "-o", "json"], kubeconfig),
        run_kubectl(["get", "deployments", "-A", "-o", "json"], kubeconfig),
        run_kubectl(["get", "daemonsets,deployments,statefulsets", "-A", "-o", "json"], kubeconfig),
        run_kubectl(["get", "pods", "-A", "-o", "json"], kubeconfig),
        run_kubectl(["get", "resourceclaims.resource.k8s.io", "-A", "-o", "json"], kubeconfig),
    )
    nodes = json_output(nodes_result, "kubectl get nodes").get("items") or []
    namespaces = [
        item
        for item in (json_output(namespaces_result, "kubectl get namespaces").get("items") or [])
        if str((item.get("metadata") or {}).get("name") or "").startswith(cluster_settings.namespace_prefix)
    ]
    deployments = json_output(deployments_result, "kubectl get deployments").get("items") or []
    components = component_status(json_output(components_result, "kubectl get cluster components").get("items") or [])
    pods = json_output(pods_result, "kubectl get pods").get("items") or []
    resource_claims = (
        json_output(claims_result, "kubectl get resource claims").get("items") or []
        if claims_result.returncode == 0
        else []
    )
    node_summaries = [_node_summary(node) for node in nodes]
    allocated_gpu_count = _active_gpu_allocations(pods, resource_claims)
    return {
        "components": components,
        "nodes": node_summaries,
        "namespaces": namespace_summary(namespaces, deployments),
        "hardware": _hardware_summary(node_summaries, allocated_gpu_count),
    }
