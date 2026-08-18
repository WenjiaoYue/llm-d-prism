"""Deploy service backed by registered legacy GuideAdapter providers."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any, Protocol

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
    DeploymentStatus,
    VersionedPayload,
)
from llm_d_bench.deploy.providers.guide_adapter import GuideAdapter, GuideDeploymentArtifact
from llm_d_bench.deploy.providers.guide_catalog import GuideCatalog


NamespaceFactory = Callable[[DeploymentCreateRequest], str]


def _readiness_is_transient(reasons: list[str]) -> bool:
    """Return true only for bounded command waits that can be retried safely."""
    timeout_markers = (
        "kubectl command timed out",
        "helm command timed out",
        "endpoint smoke test timed out",
    )
    return any(any(marker in reason.lower() for marker in timeout_markers) for reason in reasons)


class DeploymentService(Protocol):
    """Public deploy command and observation boundary."""

    async def create(self, request: DeploymentCreateRequest) -> DeploymentExecution: ...

    async def kill(
        self,
        request: DeploymentKillRequest,
        execution: DeploymentExecution,
    ) -> DeploymentExecution: ...

    async def get(self, execution_id: str) -> DeploymentExecution: ...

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

    def __init__(self, catalog: GuideCatalog, namespace_factory: NamespaceFactory) -> None:
        self._catalog = catalog
        self._namespace_factory = namespace_factory
        self._executions: dict[str, DeploymentExecution] = {}
        self._provider_executions: dict[str, tuple[GuideAdapter, GuideDeploymentArtifact, dict[str, Any]]] = {}

    async def create(self, request: DeploymentCreateRequest) -> DeploymentExecution:
        artifact_input = self._single_provider_artifact(request.configuration_artifacts)
        adapter = self._catalog.get_adapter(artifact_input.provider_ref)
        artifact = self._deployment_artifact(request, artifact_input)
        if adapter is None:
            return self._store(
                DeploymentExecution(
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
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
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
                    diagnostics=VersionedPayload(
                        schema_version="deploy-diagnostics.v1",
                        value={"reasons": validation.reasons},
                    ),
                )
            )

        provider_artifact: GuideDeploymentArtifact | None = None
        provider_execution: dict[str, Any] | None = None
        namespace: str | None = None
        try:
            provider_artifact = await adapter.render(definition, overrides)
            artifact = self._deployment_artifact(request, artifact_input, provider_artifact)
            namespace = self._namespace_factory(request)
            provider_execution = await adapter.deploy(provider_artifact, {"namespace": namespace})
            readiness = await adapter.readiness(provider_execution)
            if not readiness.accepted:
                diagnostics = await adapter.diagnostics(provider_execution)
                still_deploying = _readiness_is_transient(readiness.reasons)
                cleanup = None if still_deploying else await adapter.cleanup(provider_execution, provider_artifact)
                execution = DeploymentExecution(
                    request_id=request.request_id,
                    status=DeploymentStatus.DEPLOYING if still_deploying else DeploymentStatus.FAILED,
                    artifact=artifact,
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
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
                endpoint_url = str(provider_execution.get("endpoint_url") or "")
                if not endpoint_url:
                    raise RuntimeError("provider readiness completed without an endpoint")
                execution = DeploymentExecution(
                    request_id=request.request_id,
                    status=DeploymentStatus.READY,
                    artifact=artifact,
                    endpoint=DeploymentEndpoint(url=endpoint_url),
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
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
                    cleanup = await adapter.cleanup(provider_execution, provider_artifact)
                except Exception as cleanup_error:
                    cleanup = {"cleaned_up": False, "error": str(cleanup_error)}
            failed = self._store(
                DeploymentExecution(
                    request_id=request.request_id,
                    status=DeploymentStatus.FAILED,
                    artifact=artifact,
                    namespace=namespace,
                    configuration_artifacts=request.configuration_artifacts,
                    provenance=request.provenance,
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
            source_ref=execution.artifact.source_ref,
        )
        return adapter, artifact, {"namespace": execution.namespace}

    async def refresh_diagnostics(self, execution: DeploymentExecution) -> DeploymentExecution:
        provider_state = self._provider_executions.get(execution.execution_id)
        if provider_state is None:
            if execution.namespace is None or not execution.configuration_artifacts:
                return execution
            adapter, _artifact, provider_execution = self._restored_provider_state(execution)
        else:
            adapter, _artifact, provider_execution = provider_state
        diagnostics = await adapter.diagnostics(provider_execution)
        readiness = await adapter.readiness(provider_execution)
        endpoint = execution.endpoint
        status = execution.status
        if readiness.accepted:
            endpoint_url = str(provider_execution.get("endpoint_url") or "")
            if endpoint_url:
                endpoint = DeploymentEndpoint(url=endpoint_url)
                status = DeploymentStatus.READY
        elif self._namespace_was_deleted(readiness.reasons):
            status = DeploymentStatus.CLEANED
        elif _readiness_is_transient(readiness.reasons):
            status = DeploymentStatus.DEPLOYING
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
        diagnostics = execution.diagnostics.value if execution.diagnostics else {}
        snapshot = diagnostics.get("snapshot") if isinstance(diagnostics, dict) else None
        snapshot = snapshot if isinstance(snapshot, dict) else {}
        source_map = {
            "workload": snapshot.get("modelserver_logs"),
            "events": snapshot.get("events"),
        }
        sources = request.sources or list(source_map)
        unsupported = [source for source in sources if source not in source_map]
        if unsupported:
            raise ValueError(f"unsupported deployment log sources: {', '.join(unsupported)}")
        entries = [
            DeploymentLogEntry(
                timestamp=datetime.now(timezone.utc),
                source=source,
                message=str(source_map[source]),
            )
            for source in sources
            if source_map[source]
        ]
        offset = self._log_offset(request.cursor)
        page_entries = entries[offset : offset + request.limit]
        next_offset = offset + len(page_entries)
        next_cursor = str(next_offset) if next_offset < len(entries) else None
        evidence_refs = [ref for ref in execution.evidence_refs if ref.startswith("deployment-log://")]
        return DeploymentLogPage(
            execution_id=execution.execution_id,
            complete=not request.follow,
            evidence_refs=evidence_refs,
            entries=page_entries,
            next_cursor=next_cursor,
        )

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
                value={"provider_ref": configuration_artifact.provider_ref},
            ),
        )

    def _store(self, execution: DeploymentExecution) -> DeploymentExecution:
        self._executions[execution.execution_id] = execution
        return execution