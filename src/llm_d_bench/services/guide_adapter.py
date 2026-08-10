"""Guide deployment contracts owned by the sandbox control plane."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass(frozen=True)
class GuideDefinition:
    """Versioned deployable-guide identity and declared capability metadata."""

    guide_id: str
    source_ref: str
    content_hash: str
    maturity: str
    capabilities: dict[str, Any] = field(default_factory=dict)
    prerequisites: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class ValidationResult:
    accepted: bool
    reasons: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class GuideDeploymentArtifact:
    guide_id: str
    artifact_hash: str
    manifest_ref: str | None = None
    values_checksum: str | None = None
    source_ref: str | None = None
    guide_content_hash: str | None = None
    manifest_checksum: str | None = None


class GuideAdapter(Protocol):
    """Guide lifecycle boundary; implementations own Kubernetes interactions."""

    def discover(self) -> GuideDefinition:
        """Return the immutable guide definition represented by this adapter."""

    def validate_inputs(
        self,
        definition: GuideDefinition,
        cluster_snapshot: dict[str, Any],
        overrides: dict[str, Any],
    ) -> ValidationResult:
        """Validate structured inputs without issuing deployment commands."""

    async def render(self, definition: GuideDefinition, overrides: dict[str, Any]) -> GuideDeploymentArtifact:
        """Render a versioned deployment artifact."""

    async def deploy(self, artifact: GuideDeploymentArtifact, execution_context: dict[str, Any]) -> dict[str, Any]:
        """Apply an approved artifact through the adapter's controlled runtime."""

    async def readiness(self, execution: dict[str, Any]) -> ValidationResult:
        """Check deployment readiness."""

    async def diagnostics(self, execution: dict[str, Any]) -> dict[str, Any]:
        """Capture redacted Kubernetes state before temporary resources are cleaned up."""

    async def rollback(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        """Roll back a deployment execution."""

    async def cleanup(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        """Release temporary deployment resources."""
