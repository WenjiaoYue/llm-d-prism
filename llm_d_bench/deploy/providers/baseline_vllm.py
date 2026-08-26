"""Plain Kubernetes vLLM baseline provider using Intel DRA devices."""

from __future__ import annotations

import shutil
import tempfile
import asyncio
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

from llm_d_bench.common.hashing import stable_hash
from llm_d_bench.deploy.providers.guide_adapter import GuideDefinition, GuideDeploymentArtifact, ValidationResult
from llm_d_bench.deploy.providers.gpu_selection import gpu_device_selectors


class BaselineVllmAdapter:
    def __init__(self, command_runner, namespace_prefix: str, readiness_timeout_seconds: int, docker_path: Path | None) -> None:
        self._runner = command_runner
        self._namespace_prefix = namespace_prefix
        self._timeout = readiness_timeout_seconds
        self._docker_path = docker_path
        self._root = Path(tempfile.gettempdir()) / "prism-baseline-vllm"
        self._definition = GuideDefinition(
            guide_id="baseline-vllm",
            source_ref="generated-kubernetes-baseline",
            content_hash=stable_hash({"provider": "baseline-vllm.v1"}),
            maturity="supported-core",
            capabilities={"variant": "plain-kubernetes-vllm", "endpoint_service_name": "vllm", "endpoint_service_port": 8000},
        )

    def discover(self) -> GuideDefinition:
        return self._definition

    def validate_inputs(self, definition, cluster_snapshot: dict[str, Any], overrides: dict[str, Any]) -> ValidationResult:
        try:
            self._parameters(overrides)
        except ValueError as error:
            return ValidationResult(False, [str(error)])
        return ValidationResult(True)

    async def render(self, definition, overrides: dict[str, Any]) -> GuideDeploymentArtifact:
        parameters = self._parameters(overrides)
        if parameters["image_mode"] == "build-from-source":
            await self._build_image(parameters["build_source_url"], parameters["image"])
        digest = stable_hash(parameters)
        directory = self._root / digest
        if directory.exists():
            shutil.rmtree(directory)
        directory.mkdir(parents=True)
        manifest = directory / "manifest.yaml"
        manifest.write_text(yaml.safe_dump_all(self._resources(parameters), sort_keys=False), encoding="utf-8")
        return GuideDeploymentArtifact(
            guide_id=self._definition.guide_id,
            artifact_hash=digest,
            manifest_ref=str(manifest),
            source_ref=self._definition.source_ref,
            guide_content_hash=self._definition.content_hash,
            manifest_checksum=stable_hash({"content": manifest.read_text(encoding="utf-8")}),
        )

    async def deploy(self, artifact: GuideDeploymentArtifact, execution_context: dict[str, Any]) -> dict[str, Any]:
        namespace = self._namespace(execution_context)
        status, stdout, stderr = await self._runner(["kubectl", "create", "namespace", namespace])
        if status != 0 and "AlreadyExists" not in stderr:
            raise RuntimeError((stderr or stdout).strip())
        status, stdout, stderr = await self._runner(
            ["kubectl", "apply", "--namespace", namespace, "--filename", artifact.manifest_ref or ""]
        )
        if status != 0:
            raise RuntimeError((stderr or stdout).strip())
        return {"namespace": namespace, "artifact_hash": artifact.artifact_hash, "apply_output": stdout}

    async def readiness(self, execution: dict[str, Any]) -> ValidationResult:
        namespace = execution["namespace"]
        status, stdout, stderr = await self._runner([
            "kubectl", "rollout", "status", "deployment/vllm", "--namespace", namespace, f"--timeout={self._timeout}s",
        ])
        if status != 0:
            return ValidationResult(False, [(stderr or stdout or "deployment_not_ready").strip()])
        execution["endpoint_url"] = f"http://vllm.{namespace}.svc:8000"
        return ValidationResult(True)

    async def diagnostics(self, execution: dict[str, Any]) -> dict[str, Any]:
        namespace = execution["namespace"]

        async def capture(command):
            status, stdout, stderr = await self._runner(command)
            return (stdout if status == 0 else stderr).strip()

        status, pod_names, _stderr = await self._runner([
            "kubectl", "get", "pods", "--namespace", namespace,
            "-l", "llm-d.ai/role=decode", "-o", "jsonpath={.items[*].metadata.name}",
        ])
        logs = []
        if status == 0:
            for pod_name in pod_names.split():
                current = await capture(["kubectl", "logs", "--namespace", namespace, pod_name, "-c", "modelserver", "--tail=120"])
                previous_status, previous_stdout, previous_stderr = await self._runner([
                    "kubectl", "logs", "--namespace", namespace, pod_name,
                    "-c", "modelserver", "--previous", "--tail=120",
                ])
                previous = previous_stdout if previous_status == 0 else previous_stderr
                if previous_status != 0 and "previous terminated container" in previous and "not found" in previous:
                    previous = ""
                previous = previous.strip()
                output = "\n".join(part for part in (current, previous) if part)
                if output:
                    logs.append(f"[{pod_name}]\n{output}")

        return {
            "namespace": namespace,
            "pods": await capture(["kubectl", "get", "pods", "--namespace", namespace, "-o", "wide"]),
            "events": await capture(["kubectl", "get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"]),
            "modelserver_logs": "\n\n".join(logs),
            "captured_at": datetime.now(timezone.utc).isoformat(),
        }

    async def stop(self, execution, artifact):
        status, stdout, stderr = await self._runner([
            "kubectl", "scale", "deployment/vllm", "--namespace", execution["namespace"], "--replicas=0",
        ])
        return {"stopped": status == 0, "output": stdout, "error": stderr or None}

    async def rollback(self, execution, artifact):
        return await self.stop(execution, artifact)

    async def cleanup(self, execution, artifact, *, force: bool = False):
        status, stdout, stderr = await self._runner([
            "kubectl", "delete", "namespace", execution["namespace"], "--wait=false", "--ignore-not-found=true",
        ])
        if artifact.manifest_ref:
            shutil.rmtree(Path(artifact.manifest_ref).parent, ignore_errors=True)
        return {"cleaned_up": status == 0, "output": stdout, "error": stderr or None}

    def _namespace(self, context: dict[str, Any]) -> str:
        namespace = str(context.get("namespace") or "")
        if not namespace.startswith(self._namespace_prefix) or namespace == self._namespace_prefix:
            raise ValueError("deployment namespace is outside the configured allowlist")
        return namespace

    @staticmethod
    def _parameters(overrides: dict[str, Any]) -> dict[str, Any]:
        model = overrides.get("model") or {}
        decode = overrides.get("decode") or {}
        runtime = overrides.get("runtime") or {}
        if not isinstance(model.get("name"), str) or not model["name"]:
            raise ValueError("baseline requires model.name")
        image = runtime.get("image")
        if not isinstance(image, str) or ":" not in image:
            raise ValueError("baseline requires runtime.image with a tag")
        replicas = decode.get("replicaCount")
        tensor_parallel = decode.get("tensorParallelSize")
        if not isinstance(replicas, int) or replicas < 1 or not isinstance(tensor_parallel, int) or tensor_parallel < 1:
            raise ValueError("baseline requires positive decode replicaCount and tensorParallelSize")
        return {
            "model": model["name"], "image": image, "replicas": replicas, "tensor_parallel_size": tensor_parallel,
            "image_mode": runtime.get("imageMode"), "build_source_url": runtime.get("buildSourceUrl") or "",
            "mount_path": runtime.get("mountPath") or "",
            "environment": runtime.get("environment") or {}, "custom_parameters": overrides.get("customParameters") or [],
        }

    async def _build_image(self, source: str, image: str) -> None:
        if self._docker_path is None or not self._docker_path.is_file():
            raise ValueError("Docker is required to build an image from source")
        process = await asyncio.create_subprocess_exec(
            str(self._docker_path), "build", "--tag", image, source,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        _stdout, stderr = await process.communicate()
        if process.returncode:
            raise ValueError(f"Docker image build failed: {stderr.decode(errors='replace').strip()}")

    @staticmethod
    def _resources(parameters: dict[str, Any]) -> list[dict[str, Any]]:
        args = [parameters["model"], "--port=8000", f'--tensor-parallel-size={parameters["tensor_parallel_size"]}']
        environment = [{"name": name, "value": str(value)} for name, value in sorted(parameters["environment"].items()) if value]
        for item in parameters["custom_parameters"]:
            if item.get("target") not in {"decode", "both"}:
                continue
            if item.get("kind") == "argument":
                args.append(f'--{item["name"]}={item["value"]}')
            elif item.get("kind") == "environment":
                environment.append({"name": item["name"], "value": item["value"]})
        claim_name = "intel-claim"
        pod_spec: dict[str, Any] = {
            "enableServiceLinks": False,
            "containers": [{
                "name": "modelserver", "image": parameters["image"], "command": ["vllm", "serve"], "args": args,
                "env": environment, "ports": [{"containerPort": 8000}],
                "resources": {"claims": [{"name": claim_name}]},
                "readinessProbe": {"httpGet": {"path": "/health", "port": 8000}, "periodSeconds": 5, "failureThreshold": 120},
            }],
            "resourceClaims": [{"name": claim_name, "resourceClaimTemplateName": claim_name}],
        }
        if parameters["mount_path"]:
            pod_spec["volumes"] = [{"name": "model-cache", "hostPath": {"path": parameters["mount_path"], "type": "Directory"}}]
            pod_spec["containers"][0]["volumeMounts"] = [{"name": "model-cache", "mountPath": "/model-cache", "readOnly": True}]
            pod_spec["containers"][0]["args"][0] = "/model-cache"
        labels = {"app": "vllm", "llm-d.ai/role": "decode", "prism.ai/evaluation-kind": "baseline"}
        gpu_request: dict[str, Any] = {"name": "intel", "exactly": {"deviceClassName": "gpu.intel.com", "count": parameters["tensor_parallel_size"]}}
        selectors = gpu_device_selectors()
        if selectors:
            gpu_request["exactly"]["selectors"] = selectors
        return [
            {"apiVersion": "resource.k8s.io/v1", "kind": "ResourceClaimTemplate", "metadata": {"name": claim_name}, "spec": {"spec": {"devices": {"requests": [gpu_request]}}}},
            {"apiVersion": "apps/v1", "kind": "Deployment", "metadata": {"name": "vllm"}, "spec": {"replicas": parameters["replicas"], "selector": {"matchLabels": labels}, "template": {"metadata": {"labels": labels}, "spec": pod_spec}}},
            {"apiVersion": "v1", "kind": "Service", "metadata": {"name": "vllm"}, "spec": {"selector": labels, "ports": [{"name": "http", "port": 8000, "targetPort": 8000}]}},
        ]
