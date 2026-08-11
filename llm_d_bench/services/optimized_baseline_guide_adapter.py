"""Controlled lifecycle adapter for a pinned local optimized-baseline Guide."""

from __future__ import annotations

import re
import shutil
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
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
    supported_model_ids: tuple[str, ...] = ()
    model_token_file: Path | None = None
    rendered_overlay_root: Path = Path()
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
        model_id = str(overrides.get("model_id") or self._policy.model_id)
        if model_id not in self._supported_model_ids():
            return ValidationResult(accepted=False, reasons=["unsupported_model_mapping"])
        try:
            deployment = {name: int(overrides.get(name, 1)) for name in _DEPLOYMENT_FIELDS}
        except (TypeError, ValueError) as error:
            return ValidationResult(accepted=False, reasons=[f"invalid deployment override: {error}"])
        if any(value <= 0 for value in deployment.values()):
            return ValidationResult(accepted=False, reasons=["deployment overrides must be positive integers"])
        if deployment["accelerator_count"] != deployment["tensor_parallel_size"]:
            return ValidationResult(
                accepted=False,
                reasons=[
                    "accelerator_count must equal tensor_parallel_size for the registered single-node XPU overlay"
                ],
            )
        required = deployment["replicas"] * deployment["accelerator_count"]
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
        deployment = {name: int(overrides.get(name, 1)) for name in _DEPLOYMENT_FIELDS}
        model_id = str(overrides.get("model_id") or self._policy.model_id)
        rendered_overlay = self._render_overlay(deployment, model_id)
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
                    "rendered_overlay": str(rendered_overlay),
                }
            ),
            manifest_ref=str(rendered_overlay),
            values_checksum=stable_hash({"overrides": overrides}),
            source_ref=definition.source_ref,
            guide_content_hash=definition.content_hash,
            manifest_checksum=manifest_checksum,
        )

    async def deploy(self, artifact: GuideDeploymentArtifact, execution_context: dict[str, Any]) -> dict[str, Any]:
        self._validate_artifact(artifact)
        namespace = self._namespace(execution_context)
        rendered_overlay = Path(artifact.manifest_ref or "").resolve()
        status, stdout, stderr = await self._command_runner(["kubectl", "create", "namespace", namespace])
        if status != 0 and "alreadyexists" not in (stdout + stderr).lower():
            raise RuntimeError((stderr or stdout or "registered guide deployment failed").strip())
        if self._policy.model_token_file:
            create_secret = getattr(self._command_runner, "create_model_secret", None)
            if not callable(create_secret):
                raise RuntimeError("registered guide runner cannot provision the required model secret")
            await create_secret(namespace, self._policy.model_token_file)
        plan = [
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
            ["kubectl", "apply", "--namespace", namespace, "--kustomize", str(rendered_overlay)],
            ["kubectl", "apply", "--namespace", namespace, "--filename", str(self._policy.harness_model_pvc_path)],
        ]
        for command in plan:
            status, stdout, stderr = await self._command_runner(command)
            if status != 0:
                raise RuntimeError((stderr or stdout or "registered guide deployment failed").strip())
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
        for command in plan[len(plan) - (2 if self._policy.proxy_environment else 1) :]:
            status, stdout, stderr = await self._command_runner(command)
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

    async def diagnostics(self, execution: dict[str, Any]) -> dict[str, Any]:
        namespace = str(execution["namespace"])

        async def capture(command: list[str]) -> str:
            status, stdout, stderr = await self._command_runner(command)
            return (stdout if status == 0 else stderr).strip()

        pods = await capture(["kubectl", "get", "pods", "--namespace", namespace, "-o", "wide"])
        events = await capture(["kubectl", "get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"])
        logs = await capture([
            "kubectl", "logs", "--namespace", namespace, "-l", "llm-d.ai/role=decode",
            "-c", "modelserver", "--tail=120",
        ])
        return {
            "namespace": namespace,
            "pods": pods,
            "events": events,
            "modelserver_logs": logs,
            "captured_at": datetime.now(timezone.utc).isoformat(),
        }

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
        rendered_overlay = Path(artifact.manifest_ref or "").resolve()
        if not rendered_overlay.is_dir() or not rendered_overlay.is_relative_to(
            self._policy.rendered_overlay_root.resolve()
        ):
            raise ValueError("artifact manifest reference is outside the rendered overlay allowlist")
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

    def _render_overlay(self, deployment: dict[str, int], model_id: str) -> Path:
        rendered_overlay = (
            self._policy.rendered_overlay_root
            / stable_hash({"guide": self._definition.content_hash})
            / stable_hash({"deployment": deployment, "model_id": model_id})
            / "vllm"
        )
        if rendered_overlay.exists():
            shutil.rmtree(rendered_overlay)
        rendered_overlay.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(self._policy.overlay_path, rendered_overlay)
        patch_path = rendered_overlay / "patch-vllm.yaml"
        claim_path = rendered_overlay / "resource-claim-template.yaml"
        patch = patch_path.read_text(encoding="utf-8")
        patch = re.sub(r"(?m)^(\s*replicas:)\s*\d+", rf"\g<1> {deployment['replicas']}", patch, count=1)
        patch = re.sub(r"(?m)^(\s*--model=)\S+", rf"\g<1>{model_id}", patch, count=1)
        replacement = f"--tensor-parallel-size={deployment['tensor_parallel_size']}"
        patch = re.sub(r"--tensor-parallel-size=\d+", replacement, patch, count=1)
        tp_line = re.search(r"(?m)^(?P<indent>\s*)--tensor-parallel-size=\d+ \\$", patch)
        if tp_line is None:
            raise ValueError("registered vLLM patch is missing tensor parallelism arguments")
        indent = tp_line.group("indent")
        continuation = chr(92)
        inserted_arguments = "\n".join(
            (
                f"{indent}--max-num-seqs={deployment['max_num_seqs']} {continuation}",
                f"{indent}--max-model-len={deployment['max_model_len']} {continuation}",
            )
        )
        patch = patch[:tp_line.end()] + f"\n{inserted_arguments}" + patch[tp_line.end():]
        patch_path.write_text(patch, encoding="utf-8")
        claim = claim_path.read_text(encoding="utf-8")
        claim = re.sub(r"(?m)^(\s*count:)\s*\d+", rf"\g<1> {deployment['accelerator_count']}", claim, count=1)
        claim_path.write_text(claim, encoding="utf-8")
        return rendered_overlay.resolve()

    def _supported_model_ids(self) -> tuple[str, ...]:
        return self._policy.supported_model_ids or (self._policy.model_id,)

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


_DEPLOYMENT_FIELDS = (
    "replicas",
    "tensor_parallel_size",
    "accelerator_count",
    "max_num_seqs",
    "max_model_len",
)
