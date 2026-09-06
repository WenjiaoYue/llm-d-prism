"""Persistent asynchronous install operations for accelerator observability."""

from __future__ import annotations

import asyncio
import os
import re
import tempfile
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path

from .models import (
    AcceleratorInstallRequest,
    AcceleratorOperationResponse,
    AcceleratorStatusResponse,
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
Verifier = Callable[[str], Awaitable[AcceleratorStatusResponse]]
PostInstall = Callable[[], Awaitable[None]]


class AcceleratorOperationStore:
    def __init__(self, root: Path | None = None) -> None:
        default = Path(tempfile.gettempdir()) / "prism-monitoring-operations"
        self.root = (root or Path(os.getenv("MONITORING_OPERATION_ROOT", default))).resolve()

    def save(self, operation: AcceleratorOperationResponse) -> None:
        self.root.mkdir(parents=True, exist_ok=True)
        target = self.root / f"{operation.operation_id}.json"
        temporary = target.with_suffix(".tmp")
        temporary.write_text(operation.model_dump_json(indent=2), encoding="utf-8")
        temporary.replace(target)

    def load(self, operation_id: str) -> AcceleratorOperationResponse | None:
        if not re.fullmatch(r"[0-9a-f]{32}", operation_id):
            return None
        path = self.root / f"{operation_id}.json"
        if not path.is_file():
            return None
        return AcceleratorOperationResponse.model_validate_json(path.read_text(encoding="utf-8"))

    def recover_interrupted(self) -> list[AcceleratorOperationResponse]:
        if not self.root.is_dir():
            return []
        recovered = []
        for path in self.root.glob("*.json"):
            try:
                operation = AcceleratorOperationResponse.model_validate_json(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if operation.status not in {"queued", "running"}:
                continue
            operation.status = "failed"
            operation.finished_at = datetime.now(UTC)
            operation.error = OperationError(
                code="SERVICE_RESTARTED",
                message="Accelerator observability service restarted while the operation was running",
                retryable=True,
            )
            self.save(operation)
            recovered.append(operation)
        return recovered


class AcceleratorOperationManager:
    def __init__(self, store: AcceleratorOperationStore | None = None) -> None:
        self.store = store or AcceleratorOperationStore()
        self._operations: dict[str, AcceleratorOperationResponse] = {}
        self._active: dict[tuple[str, str], str] = {}
        self._idempotency: dict[str, str] = {}
        self._lock = asyncio.Lock()
        for operation in self.store.recover_interrupted():
            self._operations[operation.operation_id] = operation

    def get(self, operation_id: str) -> AcceleratorOperationResponse | None:
        return self._operations.get(operation_id) or self.store.load(operation_id)

    def active_id(self, context: str | None, namespace: str) -> str | None:
        return self._active.get((context or "", namespace))

    async def create(
        self,
        request: AcceleratorInstallRequest,
        *,
        context: str | None,
        argv: list[str],
        verifier: Verifier,
        idempotency_key: str | None,
        cluster_id: str | None = None,
        post_install: PostInstall | None = None,
    ) -> AcceleratorOperationResponse:
        key = (context or "", request.namespace)
        async with self._lock:
            if idempotency_key and idempotency_key in self._idempotency:
                existing = self.get(self._idempotency[idempotency_key])
                if existing:
                    return existing
            if key in self._active:
                raise RuntimeError(self._active[key])
            operation = AcceleratorOperationResponse(
                operation_id=uuid.uuid4().hex,
                status="queued",
                phase="preflight",
                accelerator=request.accelerator,
                access_mode=request.access_mode,
                namespace=request.namespace,
            )
            self._operations[operation.operation_id] = operation
            self._active[key] = operation.operation_id
            if idempotency_key:
                self._idempotency[idempotency_key] = operation.operation_id
            self.store.save(operation)
            asyncio.create_task(self._run(operation, request, key, argv, verifier, post_install, cluster_id))
            return operation

    def _append(self, operation: AcceleratorOperationResponse, message: str, level: str = "info") -> None:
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
        operation: AcceleratorOperationResponse,
        request: AcceleratorInstallRequest,
        key: tuple[str, str],
        argv: list[str],
        verifier: Verifier,
        post_install: PostInstall | None,
        cluster_id: str | None = None,
    ) -> None:
        operation.status = "running"
        operation.phase = "invoking_helm"
        operation.started_at = datetime.now(UTC)
        self.store.save(operation)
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
        try:
            process = await shell.spawn(
                argv,
                env=allowed_env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )

            async def consume() -> None:
                assert process.stdout is not None
                async for raw_line in process.stdout:
                    line = raw_line.decode(errors="replace")
                    lowered = line.lower()
                    if "waiting for" in lowered or "pending" in lowered:
                        operation.phase = "waiting_for_pods"
                    elif "servicemonitor" in lowered or "grafana" in lowered:
                        operation.phase = "configuring_monitoring"
                    elif "helm" in lowered or "chart" in lowered:
                        operation.phase = "installing_chart"
                    self._append(operation, line)
                    self.store.save(operation)

            await asyncio.wait_for(asyncio.gather(process.wait(), consume()), timeout)
            operation.exit_code = process.returncode
            if process.returncode != 0:
                raise RuntimeError(f"helm install exited with code {process.returncode}")
            if post_install is not None:
                operation.phase = "configuring_monitoring"
                self.store.save(operation)
                await post_install()
            operation.phase = "verifying"
            self.store.save(operation)
            snapshot = await verifier(request.namespace)
            if snapshot.status != "ready":
                raise RuntimeError(f"Installation completed but accelerator status is {snapshot.status}")
            operation.status = "succeeded"
            operation.phase = "completed"
            self._append(operation, "Intel GPU observability installation verified")
        except TimeoutError:
            if "process" in locals() and process.returncode is None:
                process.kill()
                await process.wait()
            operation.status = "failed"
            operation.error = OperationError(
                code="COMMAND_TIMEOUT",
                message="Intel GPU observability installation timed out",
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
