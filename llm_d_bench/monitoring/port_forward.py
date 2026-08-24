"""Shared kubectl port-forward management for observability dashboards.

ClusterIP services (Prometheus, Grafana) are not reachable from the browser, so we
open short-lived tunnels with ``kubectl port-forward`` and cache them by
``(namespace, service, remote_port)``. Tunnels bind to ``0.0.0.0`` so they are
reachable from other machines on the network, not just the host running the API.
Tunnels are terminated on application shutdown.
"""

from __future__ import annotations

import asyncio
import random
import shutil
import subprocess

_PortForwardEntry = dict[str, object]
_port_forwards: dict[tuple[str, str, int], _PortForwardEntry] = {}
_PORT_RANGE = range(18000, 19000)


class PortForwardError(Exception):
    """Raised when a port-forward cannot be established."""


def _kubectl() -> str:
    executable = shutil.which("kubectl")
    if executable is None:
        raise PortForwardError("kubectl is not installed")
    return executable


async def ensure(namespace: str, service: str, remote_port: int) -> int:
    """Ensure a tunnel to ``service`` exists and return its local port.

    The tunnel binds to ``0.0.0.0`` so the caller (typically the browser on another
    machine) can reach it via the host's network address rather than ``127.0.0.1``.
    """
    key = (namespace, service, remote_port)
    existing = _port_forwards.get(key)
    if existing is not None:
        process = existing["process"]
        if isinstance(process, subprocess.Popen) and process.poll() is None:
            return int(existing["port"])

    executable = await asyncio.to_thread(_kubectl)
    last_error = "kubectl port-forward failed"
    for _ in range(3):
        selected_port = random.SystemRandom().choice(_PORT_RANGE)
        process = await asyncio.to_thread(
            subprocess.Popen,
            [
                executable,
                "port-forward",
                "--address",
                "0.0.0.0",
                "-n",
                namespace,
                f"service/{service}",
                f"{selected_port}:{remote_port}",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        await asyncio.sleep(1)
        if process.poll() is None:
            _port_forwards[key] = {"process": process, "port": selected_port}
            return selected_port
        if process.stderr is not None:
            last_error = process.stderr.read().decode(errors="replace").strip() or last_error
    raise PortForwardError(last_error)


async def shutdown() -> None:
    processes = [
        entry["process"]
        for entry in _port_forwards.values()
        if isinstance(entry["process"], subprocess.Popen)
    ]
    for process in processes:
        if process.poll() is None:
            process.terminate()
    for process in processes:
        try:
            await asyncio.to_thread(process.wait, 5)
        except subprocess.TimeoutExpired:
            process.kill()
            await asyncio.to_thread(process.wait)
    _port_forwards.clear()
