"""Kubernetes endpoint discovery used by Simulation's in-cluster mode."""

from __future__ import annotations

import asyncio
import json
import random
import re
import shutil
import subprocess
from typing import Any

from fastapi import APIRouter, HTTPException, Query

router = APIRouter(prefix="/api/cluster", tags=["cluster"])
_port_forwards: dict[int, subprocess.Popen[bytes]] = {}
_RESOURCE_NAME = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")


def _validate_resource_name(value: str, field: str) -> str:
    if len(value) > 253 or not _RESOURCE_NAME.fullmatch(value):
        raise HTTPException(status_code=422, detail=f"{field} must be a valid Kubernetes name")
    return value


def _kubectl(command: list[str], timeout: int = 10) -> subprocess.CompletedProcess[str]:
    executable = shutil.which("kubectl")
    if executable is None:
        raise FileNotFoundError("kubectl is not installed")
    return subprocess.run(
        [executable, *command],
        capture_output=True,
        check=False,
        text=True,
        timeout=timeout,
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
async def discover_endpoints(namespace: str | None = Query(default=None, max_length=253)) -> dict:
    try:
        if namespace:
            namespaces = [_validate_resource_name(namespace, "namespace")]
        else:
            result = await asyncio.to_thread(
                _kubectl,
                ["get", "namespaces", "-o", "json"],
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
) -> dict:
    namespace = _validate_resource_name(namespace, "namespace")
    service = _validate_resource_name(service, "service")
    executable = shutil.which("kubectl")
    if executable is None:
        raise HTTPException(status_code=503, detail="kubectl is not installed")
    selected_port = local_port or random.SystemRandom().randint(18000, 19000)
    process = subprocess.Popen(
        [
            executable,
            "port-forward",
            "-n",
            namespace,
            f"service/{service}",
            f"{selected_port}:{remote_port}",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    await asyncio.sleep(1)
    if process.poll() is not None:
        stderr = process.stderr.read().decode(errors="replace").strip() if process.stderr else ""
        raise HTTPException(status_code=502, detail=stderr or "kubectl port-forward failed")
    _port_forwards[process.pid] = process
    return {
        "success": True,
        "local_port": selected_port,
        "endpoint": f"http://127.0.0.1:{selected_port}",
        "pid": process.pid,
    }


async def shutdown_port_forwards() -> None:
    for process in _port_forwards.values():
        if process.poll() is None:
            process.terminate()
    for process in _port_forwards.values():
        try:
            await asyncio.to_thread(process.wait, 5)
        except subprocess.TimeoutExpired:
            process.kill()
            await asyncio.to_thread(process.wait)
    _port_forwards.clear()


router.add_event_handler("shutdown", shutdown_port_forwards)
