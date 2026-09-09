"""Deploy service backed by registered legacy GuideAdapter providers."""

from __future__ import annotations

import asyncio
import json
import os
import threading
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Protocol
from uuid import uuid4

from llm_d_bench.common.hashing import stable_hash
from llm_d_bench.deploy.contracts import (
    ConfigurationArtifact,
    DeploymentArtifact,
    DeploymentCreateRequest,
    DeploymentEndpoint,
    DeploymentExecution,
    DeploymentKillRequest,
    DeploymentLogPage,
    DeploymentLogRequest,
    DeploymentLogEntry,
    DeploymentMetadata,
    DeploymentStatus,
    VersionedPayload,
)
from llm_d_bench.deploy.providers.guide_adapter import GuideAdapter, GuideDeploymentArtifact
from llm_d_bench.deploy.providers.guide_catalog import GuideCatalog


NamespaceFactory = Callable[[DeploymentCreateRequest], str]


def _initial_metadata(request: DeploymentCreateRequest) -> DeploymentMetadata:
    return DeploymentMetadata(description=str(request.provenance.get("description") or "").strip())


class ExecutionLogArchive:
    """Append-only deployment diagnostics retained independently of Kubernetes."""

    def __init__(self, base_dir: str | Path | None = None) -> None:
        base = Path(base_dir) if base_dir is not None else Path.home() / ".llm-d-bench" / "deploy"
        self._logs_dir = base / "logs"
        self._logs_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def append_snapshot(self, execution_id: str, phase: str, snapshot: dict[str, Any]) -> None:
        entries = {
            "workload": snapshot.get("modelserver_logs"),
            "events": snapshot.get("events"),
        }
        timestamp = datetime.now(timezone.utc).isoformat()
        with self._lock:
            archive = self._archive_path(execution_id)
            archive.parent.mkdir(parents=True, exist_ok=True)
            existing = self._recorded_messages(archive)
            with archive.open("a", encoding="utf-8") as handle:
                for source, message in entries.items():
                    if not message:
                        continue
                    rendered_message = str(message)
                    if (source, rendered_message) in existing:
                        continue
                    record = {
                        "timestamp": timestamp,
                        "phase": phase,
                        "source": source,
                        "message": rendered_message,
                    }
                    handle.write(json.dumps(record, ensure_ascii=True, separators=(",", ":")) + "\n")
                handle.flush()
                os.fsync(handle.fileno())

    def read_entries(self, execution_id: str) -> list[DeploymentLogEntry]:
        archive = self._archive_path(execution_id)
        if not archive.is_file():
            return []
        entries: list[DeploymentLogEntry] = []
        for line in archive.read_text(encoding="utf-8").splitlines():
            try:
                record = json.loads(line)
                entries.append(
                    DeploymentLogEntry(
                        timestamp=datetime.fromisoformat(record["timestamp"]),
                        source=str(record["source"]),
                        message=str(record["message"]),
                    )
                )
            except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                continue
        return entries

    def has_entries(self, execution_id: str) -> bool:
        archive = self._archive_path(execution_id)
        return archive.is_file() and archive.stat().st_size > 0

    @staticmethod
    def evidence_ref(execution_id: str) -> str:
        return f"deployment-log://{execution_id}/archive"

    def _archive_path(self, execution_id: str) -> Path:
        return self._logs_dir / execution_id / "entries.jsonl"

    @staticmethod
    def _recorded_messages(archive: Path) -> set[tuple[str, str]]:
        if not archive.is_file():
            return set()
        records = set()
        for line in archive.read_text(encoding="utf-8").splitlines():
            try:
                record = json.loads(line)
                records.add((str(record["source"]), str(record["message"])))
            except (KeyError, TypeError, ValueError, json.JSONDecodeError):
                continue
        return records


def _readiness_is_transient(reasons: list[str]) -> bool:
    """Return true for errors that reflect a temporary inability to reach the
    cluster/control-plane rather than an actual workload failure, so a brief
    network blip doesn't permanently flag a healthy deployment as failed."""
    timeout_markers = (
        "kubectl command timed out",
        "helm command timed out",
        "endpoint smoke test timed out",
    )
    connectivity_markers = (
        "was refused",
        "connection refused",
        "connection reset",
        "no route to host",
        "i/o timeout",
        "dial tcp",
        "eof",
        "tls handshake timeout",
        "unable to connect to the server",
        "client.timeout exceeded",
        "context deadline exceeded",
    )
    markers = timeout_markers + connectivity_markers
    return any(any(marker in reason.lower() for marker in markers) for reason in reasons)


class DeploymentService(Protocol):
    """Public deploy command and observation boundary."""

    async def create(
        self,
        request: DeploymentCreateRequest,
        *,
        model_token: str | None = None,
        on_initial_execution: Any | None = None,
    ) -> DeploymentExecution: ...

    async def kill(
        self,
        request: DeploymentKillRequest,
        execution: DeploymentExecution,
    ) -> DeploymentExecution: ...

    async def get(self, execution_id: str) -> DeploymentExecution: ...

    def restore_execution(self, execution: DeploymentExecution) -> None: ...

    async def get_logs(self, request: DeploymentLogRequest) -> DeploymentLogPage: ...

    async def refresh_diagnostics(self, execution: DeploymentExecution) -> DeploymentExecution: ...

    async def stop(self, execution: DeploymentExecution) -> DeploymentExecution: ...

    async def clean(self, execution: DeploymentExecution) -> DeploymentExecution: ...


class DeploymentCreationCancelled(asyncio.CancelledError):
    """Cancellation that retains the deployment execution cleaned during create."""

    def __init__(self, execution: DeploymentExecution) -> None:
        super().__init__("deployment creation cancelled")
        self.execution = execution


class GuideAdapterDeploymentService:
    """Compatibility service that delegates deployment lifecycle to GuideAdapter."""

    def __init__(
        self,
        catalog: GuideCatalog,
        namespace_factory: NamespaceFactory,
        log_archive: ExecutionLogArchive | None = None,
    ) -> None:
        self._catalog = catalog
        self._namespace_factory = namespace_factory
        self._log_archive = log_archive or ExecutionLogArchive()
        self._executions: dict[str, DeploymentExecution] = {}
        self._provider_executions: dict[str, tuple[GuideAdapter, GuideDeploymentArtifact, dict[str, Any]]] = {}

    async def create(
        self,
        request: DeploymentCreateRequest,
        *,
        model_token: str | None = None,
        on_initial_execution: Any | None = None,
    ) -> DeploymentExecution:
        execution_id = str(uuid4())
        metadata = _initial_metadata(request)
        artifact_input = self._single_provider_artifact(request.configuration_artifacts)
        adapter = self._catalog.get_adapter(artifact_input.provider_ref)
        artifact = self._deployment_artifact(request, artifact_input)
        if adapter is None:
            return self._store(
                DeploymentExecution(
                    execution_id=execution_id,
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    metadata=metadata,
                    diagnostics=VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"reason": "unsupported_deployment_provider"},
                    ),
                )
            )

        definition = adapter.discover()
        overrides = self._compatibility_overrides(artifact_input)
        cluster_snapshot = request.cluster_snapshot.value if request.cluster_snapshot else {}
        validation = adapter.validate_inputs(definition, cluster_snapshot, overrides)
        if not validation.accepted:
            return self._store(
                DeploymentExecution(
                    execution_id=execution_id,
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    metadata=metadata,
                    diagnostics=VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"reasons": validation.reasons},
                    ),
                )
            )

        provider_artifact: GuideDeploymentArtifact | None = None
        provider_execution: dict[str, Any] | None = None
        namespace: str | None = self._namespace_factory(request)
        try:
            overrides["_deployment_namespace"] = namespace
            overrides["_cluster_id"] = request.provenance.get("cluster_server_id")
            provider_artifact = await adapter.render(definition, overrides)
            artifact = self._deployment_artifact(request, artifact_input, provider_artifact)
            initial_execution = DeploymentExecution(
                execution_id=execution_id,
                request_id=request.request_id,
                status=DeploymentStatus.DEPLOYING,
                artifact=artifact,
                namespace=namespace,
                configuration_artifacts=request.configuration_artifacts,
                provenance=request.provenance,
                metadata=metadata,
            )
            self._store(initial_execution)
            if callable(on_initial_execution):
                try:
                    on_initial_execution(initial_execution)
                except Exception:
                    pass
            provider_execution = await adapter.deploy(provider_artifact, {
                "namespace": namespace,
                "deployment_policy": request.deployment_policy.value,
                "model_token": model_token,
                "provenance": request.provenance,
                "runtime": overrides.get("runtime") or {},
            })
            provider_execution["_artifact"] = provider_artifact
            deployment_snapshot = await adapter.diagnostics(provider_execution)
            self._log_archive.append_snapshot(execution_id, "deployed", deployment_snapshot)
            readiness = await adapter.readiness(provider_execution)
            if not readiness.accepted:
                diagnostics = await adapter.diagnostics(provider_execution)
                self._log_archive.append_snapshot(execution_id, "readiness_failed", diagnostics)
                still_deploying = _readiness_is_transient(readiness.reasons)
                cleanup = None if still_deploying else await adapter.cleanup(provider_execution, provider_artifact)
                execution = DeploymentExecution(
                    execution_id=execution_id,
                    request_id=request.request_id,
                    status=DeploymentStatus.DEPLOYING if still_deploying else DeploymentStatus.FAILED,
                    artifact=artifact,
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    metadata=metadata,
                    evidence_refs=list(provider_execution.get("evidence_refs") or []),
                    diagnostics=VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={
                            "reasons": readiness.reasons,
                            "snapshot": diagnostics,
                            "cleanup": cleanup,
                        },
                    ),
                )
            else:
                diagnostics = await adapter.diagnostics(provider_execution)
                self._log_archive.append_snapshot(execution_id, "ready", diagnostics)
                endpoint_url = str(provider_execution.get("endpoint_url") or "")
                if not endpoint_url:
                    raise RuntimeError("provider readiness completed without an endpoint")
                baseline_endpoint_url = str(provider_execution.get("baseline_endpoint_url") or "") or None
                execution = DeploymentExecution(
                    execution_id=execution_id,
                    request_id=request.request_id,
                    status=DeploymentStatus.READY,
                    artifact=artifact,
                    endpoint=DeploymentEndpoint(url=endpoint_url, baseline_url=baseline_endpoint_url),
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    metadata=metadata,
                    evidence_refs=list(provider_execution.get("evidence_refs") or []),
                )
            execution = self._store(execution)
            self._provider_executions[execution.execution_id] = (adapter, provider_artifact, provider_execution)
            return execution
        except BaseException as error:
            diagnostics: dict[str, Any] | None = None
            cleanup: dict[str, Any] | None = None
            if provider_artifact is not None and provider_execution is not None:
                try:
                    diagnostics = await adapter.diagnostics(provider_execution)
                    self._log_archive.append_snapshot(execution_id, "create_failed", diagnostics)
                    cleanup = await adapter.cleanup(provider_execution, provider_artifact)
                except Exception as cleanup_error:
                    cleanup = {"cleaned_up": False, "error": str(cleanup_error)}
            failed = self._store(
                DeploymentExecution(
                    execution_id=execution_id,
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    metadata=metadata,
                    diagnostics=VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"reason": str(error), "snapshot": diagnostics, "cleanup": cleanup},
                    ),
                )
            )
            if isinstance(error, asyncio.CancelledError):
                raise DeploymentCreationCancelled(failed) from error
            return failed

    async def kill(
        self,
        request: DeploymentKillRequest,
        execution: DeploymentExecution,
    ) -> DeploymentExecution:
        if request.execution_id != execution.execution_id:
            raise ValueError("kill request does not match deployment execution")
        if request.expected_namespace is not None and request.expected_namespace != execution.namespace:
            raise ValueError("kill request namespace does not match deployment execution")
        provider_state = self._provider_executions.get(execution.execution_id)
        if provider_state is None:
            raise ValueError("deployment execution is not managed by this service")
        adapter, provider_artifact, provider_execution = provider_state
        diagnostics: dict[str, Any] | None = None
        try:
            diagnostics = await adapter.diagnostics(provider_execution)
            self._archive_snapshot(execution.execution_id, "killed", diagnostics)
            cleanup = await adapter.cleanup(provider_execution, provider_artifact)
        except Exception as error:
            return self._store(
                execution.model_copy(
                    update={
                        "status": DeploymentStatus.FAILED,
                        "diagnostics": VersionedPayload(
                            schema_version="deploy-diagnostics.v1",
                            value={
                                "snapshot": diagnostics,
                                "cleanup": {"cleaned_up": False, "error": str(error)},
                                "reason": request.reason,
                            },
                        ),
                        "updated_at": datetime.now(timezone.utc),
                    }
                )
            )
        status = DeploymentStatus.CLEANED_UP if cleanup.get("cleaned_up", False) else DeploymentStatus.FAILED
        updated = execution.model_copy(
            update={
                "status": status,
                "diagnostics": VersionedPayload(
                    schema_version="deploy-diagnostics.v1",
                    value={"snapshot": diagnostics, "cleanup": cleanup, "reason": request.reason},
                ),
                "updated_at": datetime.now(timezone.utc),
            }
        )
        self._provider_executions.pop(execution.execution_id, None)
        return self._store(updated)

    async def stop(self, execution: DeploymentExecution) -> DeploymentExecution:
        provider_state = self._provider_executions.get(execution.execution_id)
        if provider_state is None:
            adapter, artifact, provider_execution = self._restored_provider_state(execution)
        else:
            adapter, artifact, provider_execution = provider_state
        diagnostics = await adapter.diagnostics(provider_execution)
        self._archive_snapshot(execution.execution_id, "stopped", diagnostics)
        stopped = await adapter.stop(provider_execution, artifact)
        return self._store(
            execution.model_copy(
                update={
                    "status": DeploymentStatus.ROLLED_BACK,
                    "diagnostics": VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"snapshot": diagnostics, "stop": stopped},
                    ),
                    "updated_at": datetime.now(timezone.utc),
                }
            )
        )

    async def clean(self, execution: DeploymentExecution, *, preserve_rendered_overlay: bool = False) -> DeploymentExecution:
        provider_state = self._provider_executions.get(execution.execution_id)
        if provider_state is None:
            adapter, artifact, provider_execution = self._restored_provider_state(execution)
        else:
            adapter, artifact, provider_execution = provider_state
        diagnostics = await adapter.diagnostics(provider_execution)
        self._archive_snapshot(execution.execution_id, "cleanup", diagnostics)
        cleanup = await adapter.cleanup(provider_execution, artifact, force=True)
        overlay_removed = False
        if cleanup.get("cleaned_up", False) and not preserve_rendered_overlay:
            remove_overlay = getattr(adapter, "remove_rendered_overlay", None)
            if callable(remove_overlay):
                overlay_removed = bool(remove_overlay(artifact))
        cleanup["rendered_overlay_preserved"] = preserve_rendered_overlay
        cleanup["rendered_overlay_removed"] = overlay_removed
        status = (
            DeploymentStatus.CLEANED
            if cleanup.get("cleaned_up", False)
            else execution.status
        )
        self._provider_executions.pop(execution.execution_id, None)
        return self._store(
            execution.model_copy(
                update={
                    "status": status,
                    "diagnostics": VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"snapshot": diagnostics, "cleanup": cleanup},
                    ),
                    "updated_at": datetime.now(timezone.utc),
                }
            )
        )

    async def get(self, execution_id: str) -> DeploymentExecution:
        try:
            return self._executions[execution_id]
        except KeyError as error:
            raise KeyError(f"unknown deployment execution: {execution_id}") from error

    def restore_execution(self, execution: DeploymentExecution) -> None:
        """Restore durable execution state needed for post-restart log reads."""
        self._executions[execution.execution_id] = execution

    def _restored_provider_state(
        self, execution: DeploymentExecution
    ) -> tuple[GuideAdapter, GuideDeploymentArtifact, dict[str, Any]]:
        if execution.namespace is None or not execution.configuration_artifacts:
            raise ValueError("deployment execution has no persisted provider context")
        provider_ref = execution.configuration_artifacts[0].provider_ref
        adapter = self._catalog.get_adapter(provider_ref)
        if adapter is None:
            raise ValueError("deployment provider is no longer registered")
        register_namespace = getattr(adapter, "register_restored_namespace", None)
        if callable(register_namespace):
            register_namespace(execution.namespace)
        artifact = GuideDeploymentArtifact(
            guide_id=provider_ref,
            artifact_hash=execution.artifact.artifact_hash,
            manifest_ref=execution.artifact.manifest_ref,
            manifest_checksum=execution.artifact.manifest_checksum,
            source_ref=execution.artifact.source_ref,
            deployment_contract=dict(execution.artifact.rendered_payload.value.get("deployment_contract") or {}),
        )
        return adapter, artifact, {"namespace": execution.namespace, "_artifact": artifact}

    async def refresh_diagnostics(self, execution: DeploymentExecution) -> DeploymentExecution:
        provider_state = self._provider_executions.get(execution.execution_id)
        if provider_state is None:
            if execution.namespace is None or not execution.configuration_artifacts:
                return execution
            adapter, _artifact, provider_execution = self._restored_provider_state(execution)
        else:
            adapter, _artifact, provider_execution = provider_state
        diagnostics = await adapter.diagnostics(provider_execution)
        self._archive_snapshot(execution.execution_id, "refreshed", diagnostics)
        readiness = await adapter.readiness(provider_execution)
        endpoint = execution.endpoint
        status = execution.status
        if readiness.accepted:
            endpoint_url = str(provider_execution.get("endpoint_url") or "")
            if endpoint_url:
                baseline_endpoint_url = (
                    str(provider_execution.get("baseline_endpoint_url") or "")
                    or (execution.endpoint.baseline_url if execution.endpoint else None)
                )
                endpoint = DeploymentEndpoint(
                    url=endpoint_url,
                    baseline_url=baseline_endpoint_url,
                )
                status = DeploymentStatus.READY
        elif self._namespace_was_deleted(readiness.reasons):
            status = DeploymentStatus.CLEANED
        elif _readiness_is_transient(readiness.reasons):
            # A transient blip (command timeout, or the control-plane being
            # briefly unreachable) says nothing about the workload itself --
            # leave the previously observed status (e.g. READY) untouched
            # instead of downgrading a healthy deployment.
            pass
        elif execution.status not in {DeploymentStatus.CLEANED, DeploymentStatus.CLEANED_UP}:
            status = DeploymentStatus.FAILED
        return self._store(
            execution.model_copy(
                update={
                    "status": status,
                    "endpoint": endpoint,
                    "diagnostics": VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"snapshot": diagnostics, "readiness": readiness.reasons},
                    ),
                    "updated_at": datetime.now(timezone.utc),
                }
            )
        )

    async def get_logs(self, request: DeploymentLogRequest) -> DeploymentLogPage:
        execution = await self.get(request.execution_id)
        archived_entries = self._log_archive.read_entries(execution.execution_id)
        if archived_entries:
            return self._log_page(execution, request, archived_entries)
        diagnostics = execution.diagnostics.value if execution.diagnostics else {}
        snapshot = diagnostics.get("snapshot") if isinstance(diagnostics, dict) else None
        snapshot = snapshot if isinstance(snapshot, dict) else {}
        if not snapshot:
            provider_state = self._provider_executions.get(execution.execution_id)
            if provider_state is None:
                adapter, _artifact, provider_execution = self._restored_provider_state(execution)
            else:
                adapter, _artifact, provider_execution = provider_state
            snapshot = await adapter.diagnostics(provider_execution)
            self._archive_snapshot(execution.execution_id, "queried", snapshot)
            execution = self._store(
                execution.model_copy(
                    update={
                        "diagnostics": VersionedPayload(
                            schema_version="deploy-diagnostics.v1",
                            value={"snapshot": snapshot},
                        ),
                        "updated_at": datetime.now(timezone.utc),
                    }
                )
            )
        source_map = {
            "workload": snapshot.get("modelserver_logs"),
            "events": snapshot.get("events"),
        }
        sources = request.sources or list(source_map)
        entries = [
            DeploymentLogEntry(
                timestamp=datetime.now(timezone.utc),
                source=source,
                message=str(source_map[source]),
            )
            for source in sources
            if source_map[source]
        ]
        return self._log_page(execution, request, entries)

    def _log_page(
        self,
        execution: DeploymentExecution,
        request: DeploymentLogRequest,
        entries: list[DeploymentLogEntry],
    ) -> DeploymentLogPage:
        sources = request.sources or ["workload", "events"]
        unsupported = [source for source in sources if source not in {"workload", "events"}]
        if unsupported:
            raise ValueError(f"unsupported deployment log sources: {', '.join(unsupported)}")
        entries = [entry for entry in entries if entry.source in sources]
        offset = self._log_offset(request.cursor)
        page_entries = entries[offset : offset + request.limit]
        next_offset = offset + len(page_entries)
        next_cursor = str(next_offset) if next_offset < len(entries) else None
        evidence_refs = [ref for ref in execution.evidence_refs if ref.startswith("deployment-log://")]
        archive_ref = self._log_archive.evidence_ref(execution.execution_id)
        if self._log_archive.has_entries(execution.execution_id) and archive_ref not in evidence_refs:
            evidence_refs.append(archive_ref)
        return DeploymentLogPage(
            execution_id=execution.execution_id,
            complete=not request.follow,
            evidence_refs=evidence_refs,
            entries=page_entries,
            next_cursor=next_cursor,
        )

    def _archive_snapshot(self, execution_id: str, phase: str, snapshot: dict[str, Any] | None) -> None:
        if snapshot:
            self._log_archive.append_snapshot(execution_id, phase, snapshot)

    @staticmethod
    def _namespace_was_deleted(reasons: list[str]) -> bool:
        return any("namespaces" in reason.lower() and "not found" in reason.lower() for reason in reasons)

    @staticmethod
    def _log_offset(cursor: str | None) -> int:
        if cursor is None:
            return 0
        try:
            offset = int(cursor)
        except ValueError as error:
            raise ValueError("deployment log cursor must be a non-negative integer") from error
        if offset < 0:
            raise ValueError("deployment log cursor must be a non-negative integer")
        return offset

    @staticmethod
    def _single_provider_artifact(artifacts: list[ConfigurationArtifact]) -> ConfigurationArtifact:
        if len(artifacts) != 1:
            raise ValueError("GuideAdapter compatibility requires exactly one configuration artifact")
        provider_refs = {artifact.provider_ref for artifact in artifacts}
        if len(provider_refs) != 1:
            raise ValueError("a deployment create request must use one deployment provider")
        return artifacts[0]

    @staticmethod
    def _compatibility_overrides(artifact: ConfigurationArtifact) -> dict[str, Any]:
        if artifact.media_type != "application/json" or artifact.content is None:
            raise ValueError("GuideAdapter compatibility requires inline JSON configuration")
        parsed = json.loads(artifact.content)
        if not isinstance(parsed, dict):
            raise ValueError("GuideAdapter compatibility configuration must be a JSON object")
        return parsed

    @staticmethod
    def _deployment_artifact(
        request: DeploymentCreateRequest,
        configuration_artifact: ConfigurationArtifact,
        provider_artifact: GuideDeploymentArtifact | None = None,
    ) -> DeploymentArtifact:
        return DeploymentArtifact(
            artifact_hash=provider_artifact.artifact_hash if provider_artifact else stable_hash(
                {"request_id": request.request_id, "checksum": configuration_artifact.checksum}
            ),
            configuration_artifact_ids=[item.artifact_id for item in request.configuration_artifacts],
            source_ref=provider_artifact.source_ref if provider_artifact else None,
            manifest_ref=provider_artifact.manifest_ref if provider_artifact else None,
            manifest_checksum=provider_artifact.manifest_checksum if provider_artifact else None,
            values_checksum=provider_artifact.values_checksum if provider_artifact else None,
            rendered_payload=VersionedPayload(
                schema_version="deploy-rendered-artifact.v1",
                value={
                    "provider_ref": configuration_artifact.provider_ref,
                    "deployment_contract": provider_artifact.deployment_contract if provider_artifact else {},
                },
            ),
        )

    def _store(self, execution: DeploymentExecution) -> DeploymentExecution:
        self._executions[execution.execution_id] = execution
        return execution