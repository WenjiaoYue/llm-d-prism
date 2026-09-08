"""Detect and install the Intel GPU DRA driver or Kubernetes device plugin.

Unlike ``llm_d_bench.monitoring.accelerator`` (which installs Intel's xpumd
*telemetry* chart on top of an already-present driver), this module installs
the driver/plugin itself -- the hardware-access prerequisite. It backs the
cluster-creation wizard's Accelerator step, which only needs "is a GPU driver
already usable on this cluster, and if not, install one" -- no telemetry, no
user-facing namespace (detection scans every namespace, so there is nothing
for the user to configure).

Deployed straight from the projects' own published kustomize manifests via
``kubectl apply -k`` (no Helm involved):
  * DRA driver: https://github.com/intel/intel-resource-drivers-for-kubernetes
  * device plugin: https://github.com/intel/intel-device-plugins-for-kubernetes

Both projects publish quarterly releases; the refs below are pinned to the
latest validated release as of this writing. Bump them when a newer release
has been validated.
"""

from __future__ import annotations

from typing import Any

from llm_d_bench.utils.kubernetes import cluster_info, list_resources, run_kubectl
from llm_d_bench.utils.shell import CommandTimeoutError

from .errors import GpuDriverError
from .models import GpuAccessMode, GpuDriverInstallResponse, GpuDriverStatusResponse

# "From sources" kustomize ref for the GPU DRA driver (deploys the
# `intel-gpu-resource-driver` namespace + kubelet-plugin DaemonSet to all
# nodes -- see doc/gpu/USAGE.md in the upstream repo).
_DRA_RELEASE_REF = "gpu-v0.11.0"

# Release tag for the GPU device plugin's NFD-based install path (NFD itself,
# its NodeFeatureRules for GPUs, then the plugin DaemonSet scoped to
# NFD-labeled nodes -- see cmd/gpu_plugin/README.md "Install with NFD").
_DEVICE_PLUGIN_RELEASE_REF = "v0.36.0"

# `kubectl apply -k` against a remote git ref fetches the manifests over the
# network first, so give it more headroom than a plain `kubectl get`.
_APPLY_TIMEOUT_SECONDS = 180.0

_LABEL = {"dra": "DRA driver", "plugin": "device plugin"}


def _is_dra_driver(item: dict[str, Any]) -> bool:
    metadata = item.get("metadata") or {}
    name = str(metadata.get("name") or "").lower()
    namespace = str(metadata.get("namespace") or "")
    labels = metadata.get("labels") or {}
    return (
        "intel-gpu-resource-driver" in name
        or namespace == "intel-gpu-resource-driver"
        or labels.get("app.kubernetes.io/name") == "intel-gpu-resource-driver"
    )


def _is_gpu_plugin(item: dict[str, Any]) -> bool:
    metadata = item.get("metadata") or {}
    name = str(metadata.get("name") or "").lower()
    labels = metadata.get("labels") or {}
    return "intel-gpu-plugin" in name or labels.get("app") == "intel-gpu-plugin"


def _daemonset_ready(item: dict[str, Any]) -> bool:
    status = item.get("status") or {}
    desired = int(status.get("desiredNumberScheduled", 0) or 0)
    ready = int(status.get("numberReady", 0) or 0)
    return desired > 0 and ready >= desired


async def get_status(access_mode: GpuAccessMode, *, cluster_id: str | None) -> GpuDriverStatusResponse:
    """Scan every namespace for a matching DaemonSet -- already-installed
    drivers are detected and reused regardless of which namespace they live
    in, so there is nothing for the caller to specify beyond the mode."""
    try:
        reachable = await cluster_info(cluster_id)
    except FileNotFoundError as error:
        raise GpuDriverError(str(error), status_code=400) from error
    if reachable.returncode != 0:
        return GpuDriverStatusResponse(
            access_mode=access_mode,
            installed=False,
            ready=False,
            cluster_reachable=False,
            message=reachable.stderr.strip() or "Kubernetes cluster is unreachable",
        )
    daemonsets = await list_resources("daemonsets", all_namespaces=True, cluster_id=cluster_id)
    matcher = _is_dra_driver if access_mode == "dra" else _is_gpu_plugin
    matched = [item for item in daemonsets if matcher(item)]
    label = _LABEL[access_mode]
    if not matched:
        return GpuDriverStatusResponse(
            access_mode=access_mode,
            installed=False,
            ready=False,
            cluster_reachable=True,
            message=f"Intel GPU {label} was not detected on this cluster.",
        )
    ready = any(_daemonset_ready(item) for item in matched)
    message = (
        f"Intel GPU {label} is installed and ready."
        if ready
        else f"Intel GPU {label} is installed but its pods are not all ready yet."
    )
    return GpuDriverStatusResponse(
        access_mode=access_mode, installed=True, ready=ready, cluster_reachable=True, message=message
    )


def _install_commands(access_mode: GpuAccessMode) -> list[list[str]]:
    if access_mode == "dra":
        return [
            [
                "apply",
                "-k",
                "https://github.com/intel/intel-resource-drivers-for-kubernetes/deployments/gpu"
                f"?ref={_DRA_RELEASE_REF}",
            ],
        ]
    ref = _DEVICE_PLUGIN_RELEASE_REF
    base = "https://github.com/intel/intel-device-plugins-for-kubernetes/deployments"
    return [
        ["apply", "-k", f"{base}/nfd?ref={ref}"],
        ["apply", "-k", f"{base}/nfd/overlays/node-feature-rules?ref={ref}"],
        ["apply", "-k", f"{base}/gpu_plugin/overlays/nfd_labeled_nodes?ref={ref}"],
    ]


async def install(access_mode: GpuAccessMode, *, cluster_id: str | None) -> GpuDriverInstallResponse:
    """Apply the upstream kustomize manifests for ``access_mode``.

    ``kubectl apply`` is declarative/idempotent, so this is safe to call even
    if some or all of the manifests are already present (e.g. a partially
    applied previous attempt, or a driver installed by other means that
    happens to share a manifest). Only applies the objects -- does not wait
    for pods to become Ready; callers should poll :func:`get_status`.
    """
    try:
        for command in _install_commands(access_mode):
            result = await run_kubectl(command, timeout=_APPLY_TIMEOUT_SECONDS, cluster_id=cluster_id)
            if result.returncode != 0:
                raise GpuDriverError(
                    f"kubectl {' '.join(command)} failed: "
                    f"{result.stderr.strip() or result.stdout.strip() or 'unknown error'}"
                )
    except FileNotFoundError as error:
        raise GpuDriverError(str(error), status_code=400) from error
    except CommandTimeoutError as error:
        raise GpuDriverError(
            f"Timed out applying Intel GPU {_LABEL[access_mode]} manifests: {error}",
            status_code=504,
        ) from error
    label = _LABEL[access_mode]
    return GpuDriverInstallResponse(
        access_mode=access_mode,
        applied=True,
        message=f"Applied the Intel GPU {label} manifests. It may take a few minutes for pods to become ready.",
    )
