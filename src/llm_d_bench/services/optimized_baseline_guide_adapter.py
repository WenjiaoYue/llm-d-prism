"""Controlled lifecycle adapter for a pinned local optimized-baseline Guide."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from llm_d_bench.core.run_models import stable_hash
from llm_d_bench.services.guide_adapter import (
    GuideAdapter,
    GuideDefinition,
    GuideDeploymentArtifact,
    ValidationResult,
)

CommandRunner = Callable[[list[str]], Awaitable[tuple[int, str, str]]]


@dataclass(frozen=True)
class OptimizedBaselineGuidePolicy:
    """Immutable paths and release identities approved for one local Guide."""

    namespace_prefix: str
    guide_root: Path
    overlay_path: Path
    router_values_path: Path
    direct_service_path: Path
    harness_model_pvc_path: Path
    router_chart: str
    router_chart_version: str
    router_release_name: str
    model_deployment_name: str
    direct_service_name: str
    model_id: str
    proxy_environment: dict[str, str] = field(default_factory=dict)
    readiness_timeout_seconds: int = 900


class OptimizedBaselineGuideAdapter(GuideAdapter):
    """Deploy the upstream local XPU overlay without reimplementing the Guide."""

    def __init__(
        self,
        definition: GuideDefinition,
        command_runner: CommandRunner,
        *,
        policy: OptimizedBaselineGuidePolicy,
    ) -> None:
        self._definition = definition
        self._command_runner = command_runner
        self._policy = policy

    def discover(self) -> GuideDefinition:
        return self._definition

    def validate_inputs(
        self,
        definition: GuideDefinition,
        cluster_snapshot: dict[str, Any],
        overrides: dict[str, Any],
    ) -> ValidationResult:
        if definition.guide_id != self._definition.guide_id:
            return ValidationResult(accepted=False, reasons=["unsupported_guide_mapping"])
        required = int(overrides.get("required_accelerators", 2) or 2)
        available = int(cluster_snapshot.get("accelerators", 0) or 0)
        if available and required > available:
            return ValidationResult(accepted=False, reasons=["insufficient_accelerators"])
        required_paths = (
            self._policy.guide_root,
            self._policy.overlay_path,
            self._policy.router_values_path,
            self._policy.direct_service_path,
        )
        if not all(path.exists() and path.is_relative_to(self._policy.guide_root) for path in required_paths[:-1]):
            return ValidationResult(accepted=False, reasons=["registered_guide_artifact_missing"])
        if not self._policy.direct_service_path.is_file():
            return ValidationResult(accepted=False, reasons=["registered_direct_service_missing"])
        return ValidationResult(accepted=True)

    async def render(self, definition: GuideDefinition, overrides: dict[str, Any]) -> GuideDeploymentArtifact:
        if definition.guide_id != self._definition.guide_id:
            raise ValueError("adapter cannot render a different guide")
        contents = {
            "overlay": _tree_checksum(self._policy.overlay_path),
            "router_values": self._policy.router_values_path.read_text(encoding="utf-8"),
            "direct_service": self._policy.direct_service_path.read_text(encoding="utf-8"),
            "harness_model_pvc": self._policy.harness_model_pvc_path.read_text(encoding="utf-8"),
        }
        manifest_checksum = stable_hash(contents)
        return GuideDeploymentArtifact(
            guide_id=definition.guide_id,
            artifact_hash=stable_hash(
                {
                    "guide": definition.content_hash,
                    "source_ref": definition.source_ref,
                    "manifest_checksum": manifest_checksum,
                    "overrides": overrides,
                }
            ),
            manifest_ref=str(self._policy.overlay_path),
            values_checksum=stable_hash({"overrides": overrides}),
            source_ref=definition.source_ref,
            guide_content_hash=definition.content_hash,
            manifest_checksum=manifest_checksum,
        )

    async def deploy(self, artifact: GuideDeploymentArtifact, execution_context: dict[str, Any]) -> dict[str, Any]:
        self._validate_artifact(artifact)
        namespace = self._namespace(execution_context)
        plan = [
            ["kubectl", "create", "namespace", namespace],
            [
                "helm",
                "upgrade",
                "--install",
                self._policy.router_release_name,
                self._policy.router_chart,
                "--namespace",
                namespace,
                "--version",
                self._policy.router_chart_version,
                "--values",
                str(self._policy.router_values_path),
            ],
            ["kubectl", "apply", "--namespace", namespace, "--kustomize", str(self._policy.overlay_path)],
            ["kubectl", "apply", "--namespace", namespace, "--filename", str(self._policy.harness_model_pvc_path)],
        ]
        if self._policy.proxy_environment:
            plan.append(
                [
                    "kubectl",
                    "set",
                    "env",
                    f"deployment/{self._policy.model_deployment_name}",
                    "--namespace",
                    namespace,
                    *[f"{key}={value}" for key, value in sorted(self._policy.proxy_environment.items())],
                ]
            )
        plan.append(["kubectl", "apply", "--namespace", namespace, "--filename", str(self._policy.direct_service_path)])
        for index, command in enumerate(plan):
            status, stdout, stderr = await self._command_runner(command)
            if index == 0 and status != 0 and "alreadyexists" in (stdout + stderr).lower():
                continue
            if status != 0:
                raise RuntimeError((stderr or stdout or "registered guide deployment failed").strip())
        execution = {"namespace": namespace, "artifact_hash": artifact.artifact_hash}
        take_evidence_refs = getattr(self._command_runner, "take_evidence_refs", None)
        if callable(take_evidence_refs):
            execution["evidence_refs"] = take_evidence_refs()
        return execution

    async def readiness(self, execution: dict[str, Any]) -> ValidationResult:
        namespace = str(execution["namespace"])
        timeout = f"--timeout={self._policy.readiness_timeout_seconds}s"
        status, stdout, stderr = await self._command_runner(
            [
                "kubectl",
                "rollout",
                "status",
                f"deployment/{self._policy.model_deployment_name}",
                "--namespace",
                namespace,
                timeout,
            ]
        )
        if status != 0:
            return ValidationResult(accepted=False, reasons=[(stderr or stdout or "deployment_not_ready").strip()])
        execution["endpoint_url"] = f"http://{self._policy.direct_service_name}.{namespace}.svc:8000"
        execution["endpoint_classification"] = "real_model_direct_endpoint"
        return ValidationResult(accepted=True)

    async def rollback(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        namespace = str(execution["namespace"])
        status, stdout, stderr = await self._command_runner(
            ["helm", "uninstall", self._policy.router_release_name, "--namespace", namespace]
        )
        return {"rolled_back": status == 0, "output": stdout, "error": stderr or None}

    async def cleanup(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        namespace = str(execution["namespace"])
        status, stdout, stderr = await self._command_runner(
            ["kubectl", "delete", "namespace", namespace, "--wait=false"]
        )
        return {"cleaned_up": status == 0, "output": stdout, "error": stderr or None}

    def _validate_artifact(self, artifact: GuideDeploymentArtifact) -> None:
        if artifact.guide_id != self._definition.guide_id:
            raise ValueError("artifact guide identity does not match registered adapter")
        source_matches = artifact.source_ref == self._definition.source_ref
        content_matches = artifact.guide_content_hash == self._definition.content_hash
        if not source_matches or not content_matches:
            raise ValueError("guide source drift detected before deployment")
        if artifact.manifest_ref != str(self._policy.overlay_path):
            raise ValueError("artifact manifest reference drift detected before deployment")
        current_checksum = stable_hash(
            {
                "overlay": _tree_checksum(self._policy.overlay_path),
                "router_values": self._policy.router_values_path.read_text(encoding="utf-8"),
                "direct_service": self._policy.direct_service_path.read_text(encoding="utf-8"),
                "harness_model_pvc": self._policy.harness_model_pvc_path.read_text(encoding="utf-8"),
            }
        )
        if artifact.manifest_checksum != current_checksum:
            raise ValueError("artifact manifest content drift detected before deployment")

    def _namespace(self, execution_context: dict[str, Any]) -> str:
        namespace = str(execution_context.get("namespace") or "")
        if not namespace.startswith(self._policy.namespace_prefix) or namespace == self._policy.namespace_prefix:
            raise ValueError("deployment namespace is outside the guide execution allowlist")
        return namespace


def _tree_checksum(path: Path) -> dict[str, str]:
    return {
        str(item.relative_to(path)): stable_hash({"content": item.read_text(encoding="utf-8")})
        for item in sorted(path.rglob("*"))
        if item.is_file()
    }
