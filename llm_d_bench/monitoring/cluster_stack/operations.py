"""Persistent asynchronous install operations for the cluster monitoring stack."""

from __future__ import annotations

import asyncio
import json
import os
import re
import tempfile
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path

from .models import (
    ClusterStackInstallRequest,
    ClusterStackOperationResponse,
    ClusterStackStatusResponse,
    OperationError,
    OperationLogEntry,
)
from llm_d_bench.utils.kubernetes import kubeconfig_environment
from llm_d_bench.utils.shell import shell

_ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_SENSITIVE_LOG_VALUE = re.compile(
    r"(?i)(admin\s+password|token|authorization|client[_ -]?secret)(\s*[:=]\s*)(\S+)"
)
_MAX_LOG_LINES = 2_000
_MAX_LOG_BYTES = 2 * 1024 * 1024
Verifier = Callable[[str], Awaitable[ClusterStackStatusResponse]]


class OperationStore:
    def __init__(self, root: Path | None = None) -> None:
        default = Path(tempfile.gettempdir()) / "prism-monitoring-operations"
        self.root = (root or Path(os.getenv("MONITORING_OPERATION_ROOT", default))).resolve()

    def save(self, operation: ClusterStackOperationResponse) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        target = self.root / f"{operation.operation_id}.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(operation.model_dump_json(indent=2), encoding="utf-8")
        temporary.replace(target)

    def load(self, operation_id: str) -> ClusterStackOperationResponse | None:
        if not re.fullmatch(r"[0-9a-f]{32}", operation_id):
            return None
        path = self.root / f"{operation_id}.json"
        if not path.is_file():
            return None
        return ClusterStackOperationResponse.model_validate_json(path.read_text(encoding="utf-8"))

    def recover_interrupted(self) -> list[ClusterStackOperationResponse]:
        if not self.root.is_dir():
            return []
        recovered = []
        for path in self.root.glob("*.json"):
            try:
                operation = ClusterStackOperationResponse.model_validate_json(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if operation.status not in {"queued", "running"}:
                continue
            operation.status = "failed"
            operation.finished_at = datetime.now(UTC)
            operation.error = OperationError(
                code="SERVICE_RESTARTED",
                message="Monitoring service restarted while the operation was running",
                retryable=True,
            )
            self.save(operation)
            recovered.append(operation)
        return recovered


class ClusterStackOperationManager:
    def __init__(self, store: OperationStore | None = None) -> None:
        self.store = store or OperationStore()
        self._operations: dict[str, ClusterStackOperationResponse] = {}
        self._active: dict[tuple[str, str], str] = {}
        self._idempotency: dict[str, str] = {}
        self._lock = asyncio.Lock()
        for operation in self.store.recover_interrupted():
            self._operations[operation.operation_id] = operation

    def get(self, operation_id: str) -> ClusterStackOperationResponse | None:
        return self._operations.get(operation_id) or self.store.load(operation_id)

    def active_id(self, context: str | None, namespace: str) -> str | None:
        return self._active.get((context or "", namespace))

    async def create(
        self,
        request: ClusterStackInstallRequest,
        *,
        context: str | None,
        script: Path,
        verifier: Verifier,
        idempotency_key: str | None,
        cluster_id: str | None = None,
    ) -> ClusterStackOperationResponse:
        key = (context or "", request.namespace)
        async with self._lock:
            if idempotency_key and idempotency_key in self._idempotency:
                existing = self.get(self._idempotency[idempotency_key])
                if existing:
                    return existing
            if key in self._active:
                raise RuntimeError(self._active[key])
            operation = ClusterStackOperationResponse(
                operation_id=uuid.uuid4().hex,
                status="queued",
                phase="preflight",
                namespace=request.namespace,
            )
            self._operations[operation.operation_id] = operation
            self._active[key] = operation.operation_id
            if idempotency_key:
                self._idempotency[idempotency_key] = operation.operation_id
            self.store.save(operation)
            asyncio.create_task(self._run(operation, request, key, script, verifier, cluster_id))
            return operation

    def _append(self, operation: ClusterStackOperationResponse, message: str, level: str = "info") -> None:
        clean = _SENSITIVE_LOG_VALUE.sub(r"\1\2[REDACTED]", _ANSI.sub("", message)).strip()
        if not clean:
            return
        operation.logs.append(
            OperationLogEntry(
                sequence=(operation.logs[-1].sequence + 1) if operation.logs else 1,
                timestamp=datetime.now(UTC),
                level=level,
                message=clean,
            )
        )
        while (
            len(operation.logs) > _MAX_LOG_LINES
            or sum(len(entry.message.encode()) for entry in operation.logs) > _MAX_LOG_BYTES
        ):
            operation.logs.pop(0)

    async def _run(
        self,
        operation: ClusterStackOperationResponse,
        request: ClusterStackInstallRequest,
        key: tuple[str, str],
        script: Path,
        verifier: Verifier,
        cluster_id: str | None = None,
    ) -> None:
        operation.status = "running"
        operation.started_at = datetime.now(UTC)
        self.store.save(operation)

        install_argv = [str(script), "--namespace", request.namespace]
        if request.mode == "individual":
            install_argv.append("--individual")
        if request.enable_tls:
            install_argv.append("--enable-tls")

        commands: list[tuple[list[str], str]] = []
        if request.reinstall:
            commands.append(
                ([str(script), "--namespace", request.namespace, "--uninstall"], "uninstalling")
            )
            self._append(operation, "Reinstalling: removing the existing stack and its metrics data", "warning")
        commands.append((install_argv, "invoking_installer"))

        try:
            for argv, phase in commands:
                operation.phase = phase
                self.store.save(operation)
                operation.exit_code = await self._run_command(operation, argv, script, cluster_id)
                if operation.exit_code != 0:
                    raise RuntimeError(f"Installer exited with code {operation.exit_code}")
            operation.phase = "verifying"
            self.store.save(operation)
            snapshot = await verifier(request.namespace)
            if snapshot.status != "ready":
                raise RuntimeError(f"Installation completed but stack status is {snapshot.status}")
            operation.status = "succeeded"
            operation.phase = "completed"
            self._append(operation, "Monitoring stack installation verified")
        except TimeoutError:
            operation.status = "failed"
            operation.error = OperationError(
                code="COMMAND_TIMEOUT",
                message="Monitoring installation timed out",
                retryable=True,
            )
            self._append(operation, operation.error.message, "error")
        except Exception as error:
            operation.status = "failed"
            code = "INSTALL_VERIFICATION_FAILED" if operation.phase == "verifying" else "INSTALL_FAILED"
            operation.error = OperationError(code=code, message=str(error), retryable=True)
            self._append(operation, str(error), "error")
        finally:
            operation.finished_at = datetime.now(UTC)
            self._active.pop(key, None)
            self.store.save(operation)

    async def _run_command(
        self,
        operation: ClusterStackOperationResponse,
        argv: list[str],
        script: Path,
        cluster_id: str | None = None,
    ) -> int:
        allowed_env = {
            name: value
            for name, value in os.environ.items()
            if name in {"PATH", "HOME", "KUBECONFIG", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"}
        }
        if cluster_id:
            try:
                kubeconfig = kubeconfig_environment(cluster_id).get("KUBECONFIG")
            except FileNotFoundError:
                kubeconfig = None
            if kubeconfig:
                allowed_env["KUBECONFIG"] = kubeconfig
        timeout = float(os.getenv("MONITORING_INSTALL_TIMEOUT_SECONDS", "900"))
        process = await shell.spawn(
            argv,
            cwd=script.parent,
            env=allowed_env,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )

        async def consume() -> None:
            assert process.stdout is not None
            async for raw_line in process.stdout:
                line = raw_line.decode(errors="replace")
                lowered = line.lower()
                if "uninstall" in lowered or "deleting" in lowered:
                    operation.phase = "uninstalling"
                elif "dashboard" in lowered:
                    operation.phase = "loading_dashboards"
                elif "waiting for" in lowered:
                    operation.phase = "waiting_for_components"
                elif "crd" in lowered:
                    operation.phase = "installing_crds"
                elif "helm" in lowered or "prometheus stack" in lowered:
                    operation.phase = "installing_chart"
                self._append(operation, line)
                self.store.save(operation)

        try:
            await asyncio.wait_for(asyncio.gather(process.wait(), consume()), timeout)
        except TimeoutError:
            if process.returncode is None:
                process.kill()
                await process.wait()
            raise
        return process.returncode
