"""Kubernetes endpoint discovery used by Simulation's in-cluster mode."""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
from dataclasses import dataclass
from typing import Any, Mapping
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query

from llm_d_bench.cluster import registry, require_active_session
from llm_d_bench.utils.shell import CommandResult, run_sync, spawn, which

router = APIRouter(prefix="/api/cluster", tags=["cluster"])


@dataclass
class PortForward:
    id: str
    namespace: str
    service: str
    remote_port: int
    address: str | None
    process: asyncio.subprocess.Process
    local_port: int
    session_id: str | None = None
    cluster_id: str | None = None

    @property
    def key(self) -> tuple[str, str, int, str | None, str | None]:
        return (self.namespace, self.service, self.remote_port, self.address, self.cluster_id)


class PortForwardError(Exception):
    """Raised when a port-forward cannot be established."""


_port_forwards: dict[tuple[str, str, int, str | None, str | None], PortForward] = {}
_PORT_RANGE = range(18000, 19000)
_RESOURCE_NAME = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


def _validate_resource_name(value: str, field: str) -> str:
    if len(value) > 253 or not _RESOURCE_NAME.fullmatch(value):
        raise HTTPException(status_code=422, detail=f"{field} must be a valid Kubernetes name")
    return value


def kubeconfig_environment(cluster_id: str | None = None) -> dict[str, str]:
    """Environment pointing ``kubectl`` at a cluster's kubeconfig.

    With ``cluster_id`` set, resolves that cluster's kubeconfig and injects
    ``KUBECONFIG``. Otherwise no ``KUBECONFIG`` is injected, so ``kubectl`` uses
    its ambient context. Raises :class:`FileNotFoundError` when ``cluster_id``
    references an unknown cluster.
    """
    environment = dict(os.environ)
    if cluster_id:
        cluster = registry.get_cluster(cluster_id)
        if cluster is None:
            raise FileNotFoundError(f"cluster {cluster_id!r} not found")
        path = registry.kubeconfig_path(cluster.id)
        if path.is_file():
            environment["KUBECONFIG"] = str(path)
    return environment


def _kubectl(command: list[str], timeout: int = 10, cluster_id: str | None = None) -> CommandResult:
    if which("kubectl") is None:
        raise FileNotFoundError("kubectl is not installed")
    return run_sync(
        ["kubectl", *command],
        timeout=timeout,
        env=kubeconfig_environment(cluster_id),
    )


def _service_endpoint(namespace: str, item: dict[str, Any]) -> dict[str, Any] | None:
    metadata = item.get("metadata") or {}
    spec = item.get("spec") or {}
    service = str(metadata.get("name") or "")
    if not service or not any(token in service.lower() for token in ("gateway", "istio", "inference")):
        return None
    ports = spec.get("ports") or []
    preferred = next(
        (
            port
            for port in ports
            if str(port.get("port")) == "80" or str(port.get("name") or "").lower() in {"http", "default", "web"}
        ),
        None,
    )
    if preferred is None:
        preferred = next(
            (port for port in ports if str(port.get("name") or "").lower() not in {"status", "status-port", "metrics"}),
            {},
        )
    port = int(preferred.get("port", 80))
    return {
        "namespace": namespace,
        "service": service,
        "type": spec.get("type", "ClusterIP"),
        "cluster_ip": spec.get("clusterIP"),
        "port": port,
        "internal_url": f"http://{service}.{namespace}.svc.cluster.local:{port}",
        "local_url": None,
        "model": None,
    }


@router.get("/endpoints")
async def discover_endpoints(
    namespace: str | None = Query(default=None, max_length=253),
    cluster_id: str | None = Query(default=None, max_length=64),
) -> dict:
    try:
        if namespace:
            namespaces = [_validate_resource_name(namespace, "namespace")]
        else:
            result = await asyncio.to_thread(
                _kubectl,
                ["get", "namespaces", "-o", "json"],
                cluster_id=cluster_id,
            )
            if result.returncode != 0:
                return {"endpoints": [], "total": 0, "error": result.stderr.strip()}
            namespace_items = json.loads(result.stdout).get("items", [])
            all_namespaces = [str((item.get("metadata") or {}).get("name") or "") for item in namespace_items]
            relevant = [
                name
                for name in all_namespaces
                if name and any(token in name.lower() for token in ("llm", "inference", "model", "bench"))
            ]
            namespaces = (relevant or all_namespaces)[:50]

        endpoints: list[dict[str, Any]] = []
        for current_namespace in namespaces:
            result = await asyncio.to_thread(
                _kubectl,
                ["get", "services", "-n", current_namespace, "-o", "json"],
                cluster_id=cluster_id,
            )
            if result.returncode != 0:
                continue
            for item in json.loads(result.stdout).get("items", []):
                endpoint = _service_endpoint(current_namespace, item)
                if endpoint is not None:
                    endpoints.append(endpoint)
        return {"endpoints": endpoints, "total": len(endpoints)}
    except FileNotFoundError as error:
        return {"endpoints": [], "total": 0, "error": str(error)}
    except TimeoutError:
        return {"endpoints": [], "total": 0, "error": "Timed out while querying Kubernetes"}
    except (json.JSONDecodeError, OSError) as error:
        raise HTTPException(status_code=502, detail=f"Unable to query Kubernetes: {error}") from error


async def _launch_port_forward(
    namespace: str,
    service: str,
    local_port: int,
    remote_port: int,
    *,
    address: str | None = None,
    env: Mapping[str, str] | None = None,
    cluster_id: str | None = None,
) -> asyncio.subprocess.Process:
    """Spawn a ``kubectl port-forward`` process without waiting for it."""
    command = ["kubectl", "port-forward"]
    if address:
        command += ["--address", address]
    command += ["-n", namespace, f"service/{service}", f"{local_port}:{remote_port}"]
    if env is None:
        env = kubeconfig_environment(cluster_id)
    return await spawn(
        command,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        env=env,
    )


async def _wait_port_forward(process: asyncio.subprocess.Process) -> tuple[bool, str]:
    """Wait briefly for a port-forward to settle; return ``(alive, stderr)``."""
    await asyncio.sleep(1)
    if process.returncode is None:
        return True, ""
    _stdout, stderr = await process.communicate()
    return False, stderr.decode(errors="replace").strip()


async def _terminate_process(process: asyncio.subprocess.Process) -> None:
    """Terminate a running process, escalating to ``kill`` after a timeout."""
    if process.returncode is not None:
        return
    process.terminate()
    try:
        await asyncio.wait_for(process.wait(), timeout=5)
    except TimeoutError:
        process.kill()
        await process.wait()


async def ensure_port_forward(
    namespace: str,
    service: str,
    remote_port: int,
    *,
    local_port: int = 0,
    address: str | None = None,
    env: Mapping[str, str] | None = None,
    cluster_id: str | None = None,
) -> PortForward:
    """Start (or reuse) a ``kubectl port-forward`` tunnel and return its handle.

    Tunnels are cached by ``(namespace, service, remote_port, address, cluster_id)`` so
    repeated requests for the same service reuse the same process. Pass
    ``address="0.0.0.0"`` to make the tunnel reachable from other machines (e.g.
    browser dashboards); the default (``None``) binds to localhost. When ``cluster_id``
    is provided its kubeconfig is used; otherwise the current cluster is used.
    """
    key = (namespace, service, remote_port, address, cluster_id)
    existing = _port_forwards.get(key)
    if existing is not None and existing.process.returncode is None:
        return existing

    if env is None:
        env = kubeconfig_environment(cluster_id)

    if which("kubectl") is None:
        raise PortForwardError("kubectl is not installed")

    last_error = "kubectl port-forward failed"
    for _ in range(3):
        selected_port = local_port or random.SystemRandom().choice(_PORT_RANGE)
        process = await _launch_port_forward(
            namespace, service, selected_port, remote_port, address=address, env=env
        )
        ready, stderr = await _wait_port_forward(process)
        if ready:
            forward = PortForward(
                id=str(uuid4()),
                namespace=namespace,
                service=service,
                remote_port=remote_port,
                address=address,
                process=process,
                local_port=selected_port,
                cluster_id=cluster_id,
            )
            _port_forwards[key] = forward
            asyncio.create_task(_watch_port_forward(forward))
            return forward
        if stderr:
            last_error = stderr
    raise PortForwardError(last_error)


@router.post("/port-forward")
async def start_port_forward(
    namespace: str = Query(max_length=253),
    service: str = Query(max_length=253),
    local_port: int = Query(default=0, ge=0, le=65535),
    remote_port: int = Query(default=80, ge=1, le=65535),
    cluster_id: str | None = Query(default=None, max_length=64),
) -> dict:
    namespace = _validate_resource_name(namespace, "namespace")
    service = _validate_resource_name(service, "service")
    if which("kubectl") is None:
        raise HTTPException(status_code=503, detail="kubectl is not installed")
    try:
        forward = await ensure_port_forward(
            namespace, service, remote_port, local_port=local_port, cluster_id=cluster_id
        )
    except FileNotFoundError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except PortForwardError as error:
        raise HTTPException(status_code=502, detail=str(error)) from error
    return {
        "success": True,
        "id": forward.id,
        "local_port": forward.local_port,
        "endpoint": f"http://127.0.0.1:{forward.local_port}",
    }


async def _watch_port_forward(forward: PortForward) -> None:
    await forward.process.communicate()
    if _port_forwards.get(forward.key) is forward:
        _port_forwards.pop(forward.key, None)


async def _watch_port_forward_session(forward: PortForward) -> None:
    while _port_forwards.get(forward.key) is forward and forward.process.returncode is None:
        await asyncio.sleep(5)
        try:
            require_active_session(forward.session_id)
        except ValueError:
            await _stop_port_forward(forward)
            return


async def _stop_port_forward(forward: PortForward) -> None:
    _port_forwards.pop(forward.key, None)
    await _terminate_process(forward.process)


@router.delete("/port-forwards/{forward_id}", status_code=204)
async def stop_port_forward(forward_id: str) -> None:
    forward = next((item for item in _port_forwards.values() if item.id == forward_id), None)
    if forward is None:
        raise HTTPException(status_code=404, detail="port-forward not found")
    await _stop_port_forward(forward)


@router.delete("/sessions/{session_id}/port-forwards", status_code=204)
async def stop_session_port_forwards(session_id: str) -> None:
    try:
        require_active_session(session_id)
    except ValueError:
        pass
    forwards = [forward for forward in _port_forwards.values() if forward.session_id == session_id]
    await asyncio.gather(*(_stop_port_forward(forward) for forward in forwards))


@router.get("/sessions/{session_id}")
async def get_session(session_id: str) -> dict:
    try:
        session = require_active_session(session_id)
        return {"id": session.id, "server_id": session.server_id, "created_at": session.created_at, "status": "connected"}
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


async def shutdown_port_forwards() -> None:
    await asyncio.gather(*(_stop_port_forward(forward) for forward in list(_port_forwards.values())))


router.add_event_handler("shutdown", shutdown_port_forwards)
