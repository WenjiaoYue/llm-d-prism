"""Kubernetes endpoint discovery used by Simulation's in-cluster mode."""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import shutil
import subprocess
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Query

from llm_d_bench.cluster import deployment_runtime_overrides, require_active_session

router = APIRouter(prefix="/api/cluster", tags=["cluster"])


@dataclass
class PortForward:
    id: str
    session_id: str | None
    process: asyncio.subprocess.Process
    local_port: int


_port_forwards: dict[str, PortForward] = {}
_RESOURCE_NAME = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


def _validate_resource_name(value: str, field: str) -> str:
    if len(value) > 253 or not _RESOURCE_NAME.fullmatch(value):
        raise HTTPException(status_code=422, detail=f"{field} must be a valid Kubernetes name")
    return value


def _kubectl(command: list[str], timeout: int = 10, session_id: str | None = None) -> subprocess.CompletedProcess[str]:
    executable = shutil.which("kubectl")
    if executable is None:
        raise FileNotFoundError("kubectl is not installed")
    return subprocess.run(
        [executable, *command],
        capture_output=True,
        check=False,
        text=True,
        timeout=timeout,
        env={**os.environ, **deployment_runtime_overrides(session_id)},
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
    cluster_session_id: str | None = Query(default=None, max_length=36),
) -> dict:
    try:
        if namespace:
            namespaces = [_validate_resource_name(namespace, "namespace")]
        else:
            result = await asyncio.to_thread(
                _kubectl,
                ["get", "namespaces", "-o", "json"],
                session_id=cluster_session_id,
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
                session_id=cluster_session_id,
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
    except subprocess.TimeoutExpired:
        return {"endpoints": [], "total": 0, "error": "Timed out while querying Kubernetes"}
    except (json.JSONDecodeError, OSError) as error:
        raise HTTPException(status_code=502, detail=f"Unable to query Kubernetes: {error}") from error


@router.post("/port-forward")
async def start_port_forward(
    namespace: str = Query(max_length=253),
    service: str = Query(max_length=253),
    local_port: int = Query(default=0, ge=0, le=65535),
    remote_port: int = Query(default=80, ge=1, le=65535),
    cluster_session_id: str | None = Query(default=None, max_length=36),
) -> dict:
    namespace = _validate_resource_name(namespace, "namespace")
    service = _validate_resource_name(service, "service")
    executable = shutil.which("kubectl")
    if executable is None:
        raise HTTPException(status_code=503, detail="kubectl is not installed")
    try:
        environment = {**os.environ, **deployment_runtime_overrides(cluster_session_id)}
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    selected_port = local_port or random.SystemRandom().randint(18000, 19000)
    process = await asyncio.create_subprocess_exec(
        executable,
        "port-forward",
        "-n",
        namespace,
        f"service/{service}",
        f"{selected_port}:{remote_port}",
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        env=environment,
    )
    await asyncio.sleep(1)
    if process.returncode is not None:
        _stdout, stderr = await process.communicate()
        raise HTTPException(status_code=502, detail=stderr.decode(errors="replace").strip() or "kubectl port-forward failed")
    forward_id = str(uuid4())
    forward = PortForward(forward_id, cluster_session_id, process, selected_port)
    _port_forwards[forward_id] = forward
    asyncio.create_task(_watch_port_forward(forward))
    if cluster_session_id:
        asyncio.create_task(_watch_port_forward_session(forward))
    return {
        "success": True,
        "id": forward_id,
        "local_port": selected_port,
        "endpoint": f"http://127.0.0.1:{selected_port}",
    }


async def _watch_port_forward(forward: PortForward) -> None:
    await forward.process.communicate()
    if _port_forwards.get(forward.id) is forward:
        _port_forwards.pop(forward.id, None)


async def _watch_port_forward_session(forward: PortForward) -> None:
    while _port_forwards.get(forward.id) is forward and forward.process.returncode is None:
        await asyncio.sleep(5)
        try:
            require_active_session(forward.session_id)
        except ValueError:
            await _stop_port_forward(forward)
            return


async def _stop_port_forward(forward: PortForward) -> None:
    _port_forwards.pop(forward.id, None)
    if forward.process.returncode is not None:
        return
    forward.process.terminate()
    try:
        await asyncio.wait_for(forward.process.wait(), timeout=5)
    except TimeoutError:
        forward.process.kill()
        await forward.process.wait()


@router.delete("/port-forwards/{forward_id}", status_code=204)
async def stop_port_forward(forward_id: str) -> None:
    forward = _port_forwards.get(forward_id)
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
