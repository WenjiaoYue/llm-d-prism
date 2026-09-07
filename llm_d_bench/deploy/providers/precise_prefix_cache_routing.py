"""Precise prefix-cache routing (KV-event driven, EPP-scored) deployment adapter.

Deploys the upstream Kustomize modelserver overlay together with the upstream
render (tokenizer) Service and a Prism-authored baseline round-robin Service,
then Helm-installs the llm-d router with the Guide's KV-cache-aware EPP plugin
chain patched to match the requested model. On readiness this exposes two
endpoints: the EPP-routed `endpoint_url` and a `baseline_endpoint_url` (a plain
Kubernetes Service, no EPP) -- so Evaluate can compare precise routing against
a stock Service without a second deployment, matching the Guide's own
published benchmark methodology (see upstream
`guides/precise-prefix-cache-routing/benchmark-results/*.md`).

Modeled on `pd_disaggregation.py` (list-style container `args`, not the
shell-string convention `helm_kustomize.py` assumes) rather than reusing
`HelmKustomizeGuideAdapter`, since this Guide's upstream template uses a
different container-args shape.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
from pathlib import Path
from typing import Any

import yaml

from llm_d_bench.common.hashing import stable_hash
from llm_d_bench.deploy.providers.guide_adapter import GuideDefinition, GuideDeploymentArtifact, ValidationResult
from llm_d_bench.deploy.providers.storage_mount import resolve_mount
from llm_d_bench.utils.paths import prism_temp_root

# Upstream sample calibration is used only during the short bootstrap interval
# before the model is ready. Readiness always replaces it with a live measurement
# from the selected model/TP/replica/hardware deployment before Evaluate can run.
UPSTREAM_SAMPLE_PEAK_PREFILL_THROUGHPUT = 15926

_ROUTER_CHART = "oci://ghcr.io/llm-d/charts/llm-d-router-standalone"
# v0.9.0's EPP strictly rejects `precise-prefix-cache-producer.kvEventsConfig.
# podDiscoveryConfig.replaySocketPort` ("unknown field") because that key was added
# after v0.9.0 -- but it's already present in this guide's checked-out upstream
# router values (guides/precise-prefix-cache-routing/router/*.values.yaml on `main`).
# v0.10.0 is the oldest published chart whose EPP image accepts it.
_ROUTER_CHART_VERSION = "v0.10.0"
_RELEASE_NAME = "precise-prefix-cache-routing"
_DECODE_DEPLOYMENT = "precise-prefix-cache-routing-xpu-vllm-decode"


class PrecisePrefixCacheRoutingAdapter:
    """Structured XPU precise-prefix-cache-routing deployment adapter."""

    published_manifest_lifecycle = True

    def __init__(
        self, command_runner, guide_root: Path, namespace_prefix: str, timeout: int,
        helm_path: Path, kubeconfig: str | None,
    ) -> None:
        self._runner = command_runner
        self._modelserver_source = guide_root / "guides/precise-prefix-cache-routing/modelserver/xpu/vllm"
        self._render_source = guide_root / "guides/precise-prefix-cache-routing/render"
        self._baseline_source = (
            Path(__file__).resolve().parent / "guide_overlays" / "precise-prefix-cache-routing" / "baseline"
        )
        self._router_base_values = guide_root / "guides/recipes/router/base.values.yaml"
        self._router_values = guide_root / "guides/precise-prefix-cache-routing/router/precise-prefix-cache-routing.values.yaml"
        self._calibration_script = guide_root / "guides/recipes/router/calibration/calibrate.sh"
        self._root = prism_temp_root("prism-precise-prefix-cache-routing")
        self._namespace_prefix = namespace_prefix
        self._timeout = timeout
        self._helm_path = helm_path
        self._environment = {**os.environ, "KUBECONFIG": kubeconfig} if kubeconfig else None
        self._guide_root = guide_root
        self._definition = GuideDefinition(
            "precise-prefix-cache-routing", "local-precise-prefix-cache-routing",
            stable_hash({
                "modelserver": str(self._modelserver_source), "render": str(self._render_source),
                "baseline": str(self._baseline_source), "router_values": str(self._router_values),
            }),
            "supported-extension",
            {
                "variant": "xpu-routed-guide", "structured_custom_parameters": True,
                "endpoint_service_name": f"{_RELEASE_NAME}-epp", "endpoint_service_port": 80,
                "baseline_endpoint_service_name": f"{_RELEASE_NAME}-baseline", "baseline_endpoint_service_port": 8000,
            },
        )

    def discover(self) -> GuideDefinition:
        return self._definition

    def register_restored_namespace(self, namespace: str) -> None:
        register = getattr(self._runner, "register_restored_namespace", None)
        if callable(register):
            register(namespace)

    def validate_inputs(self, definition, cluster_snapshot: dict[str, Any], overrides: dict[str, Any]) -> ValidationResult:
        try:
            self._parameters(overrides)
            for path in (self._modelserver_source, self._render_source, self._baseline_source):
                if not path.is_dir():
                    raise ValueError(f"registered precise-prefix-cache-routing artifact is unavailable: {path}")
            if not self._router_base_values.is_file() or not self._router_values.is_file():
                raise ValueError("registered precise-prefix-cache-routing router values are unavailable")
            if not self._calibration_script.is_file():
                raise ValueError("registered router calibration recipe is unavailable")
        except ValueError as error:
            return ValidationResult(False, [str(error)])
        return ValidationResult(True)

    async def render(self, definition, overrides: dict[str, Any]) -> GuideDeploymentArtifact:
        if definition.guide_id != self._definition.guide_id:
            raise ValueError("adapter cannot render a different guide")
        parameters = self._parameters(overrides)
        parameters["resolved_mount"] = await resolve_mount(
            overrides.get("runtime") or {}, cluster_id=overrides.get("_cluster_id"),
            namespace=overrides.get("_deployment_namespace"),
        )
        digest = stable_hash(parameters)
        directory = self._root / digest
        if directory.exists():
            shutil.rmtree(directory)
        directory.mkdir(parents=True)

        documents = await self._kustomize_build(self._modelserver_source)
        self._patch_modelserver(documents, parameters)
        manifest = directory / "manifest.yaml"
        manifest.write_text(yaml.safe_dump_all(documents, sort_keys=False), encoding="utf-8")

        if parameters["router_values_override"]:
            (directory / "router-values-override.yaml").write_text(
                parameters["router_values_override"], encoding="utf-8",
            )
        else:
            (directory / "router-values-patched.yaml").write_text(
                self._patched_router_values(parameters["model"], parameters["peak_prefill_throughput"]),
                encoding="utf-8",
            )

        return GuideDeploymentArtifact(
            guide_id=self._definition.guide_id, artifact_hash=digest, manifest_ref=str(manifest),
            source_ref=self._definition.source_ref, guide_content_hash=self._definition.content_hash,
            manifest_checksum=stable_hash({"parameters": parameters}),
        )

    async def deploy(self, artifact: GuideDeploymentArtifact, execution_context: dict[str, Any]) -> dict[str, Any]:
        namespace = self._namespace(execution_context)
        status, stdout, stderr = await self._runner(["kubectl", "create", "namespace", namespace])
        if status != 0 and "AlreadyExists" not in stderr:
            raise RuntimeError((stderr or stdout).strip())
        for source in (self._render_source, self._baseline_source):
            status, stdout, stderr = await self._runner([
                "kubectl", "apply", "--namespace", namespace, "-k", str(source),
            ])
            if status != 0:
                raise RuntimeError((stderr or stdout).strip())
        router_values_path = self._resolve_router_values(artifact)
        helm = await asyncio.create_subprocess_exec(
            str(self._helm_path), "upgrade", "--install", _RELEASE_NAME, _ROUTER_CHART,
            "--namespace", namespace, "--version", _ROUTER_CHART_VERSION,
            "--values", str(self._router_base_values), "--values", str(router_values_path),
            env=self._environment, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        helm_stdout, helm_stderr = await helm.communicate()
        if helm.returncode:
            raise RuntimeError((helm_stderr or helm_stdout).decode(errors="replace").strip())
        status, stdout, stderr = await self._runner([
            "kubectl", "apply", "--namespace", namespace, "--filename", artifact.manifest_ref or "",
        ])
        if status != 0:
            raise RuntimeError((stderr or stdout).strip())
        manifest_text = Path(artifact.manifest_ref or "").read_text(encoding="utf-8")
        return {
            "namespace": namespace,
            "artifact_hash": artifact.artifact_hash,
            "apply_output": stdout,
            "model": self._extract_model_name(manifest_text),
            "calibration_chunk_size": self._extract_calibration_chunk_size(manifest_text),
            "router_values_path": str(router_values_path),
        }

    async def readiness(self, execution: dict[str, Any]) -> ValidationResult:
        namespace = execution["namespace"]
        status, stdout, stderr = await self._runner([
            "kubectl", "rollout", "status", f"deployment/{_DECODE_DEPLOYMENT}",
            "--namespace", namespace, f"--timeout={self._timeout}s",
        ])
        if status != 0:
            return ValidationResult(False, [(stderr or stdout or "deployment_not_ready").strip()])
        try:
            measured = await self._calibrate_peak_prefill_throughput(
                namespace,
                str(execution.get("model") or ""),
                int(execution.get("calibration_chunk_size") or 8192),
            )
            await self._apply_calibrated_router_values(execution, measured)
        except (OSError, RuntimeError, ValueError) as error:
            return ValidationResult(False, [f"peakPrefillThroughput calibration failed: {error}"])
        status, stdout, stderr = await self._runner([
            "kubectl", "rollout", "status", f"deployment/{_RELEASE_NAME}-epp",
            "--namespace", namespace, f"--timeout={self._timeout}s",
        ])
        if status != 0:
            return ValidationResult(False, [(stderr or stdout or "calibrated_router_not_ready").strip()])
        execution["calibrated_peak_prefill_throughput"] = measured
        execution["endpoint_url"] = f"http://{_RELEASE_NAME}-epp.{namespace}.svc:80"
        execution["baseline_endpoint_url"] = f"http://{_RELEASE_NAME}-baseline.{namespace}.svc:8000"
        return ValidationResult(True)

    async def diagnostics(self, execution: dict[str, Any]) -> dict[str, Any]:
        namespace = execution["namespace"]

        async def capture(command: list[str]) -> str:
            status, stdout, stderr = await self._runner(command)
            return (stdout if status == 0 else stderr).strip()

        return {
            "namespace": namespace,
            "pods": await capture(["kubectl", "get", "pods", "--namespace", namespace, "-o", "wide"]),
            "events": await capture(["kubectl", "get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"]),
            "modelserver_logs": await capture([
                "kubectl", "logs", "--namespace", namespace, "-l", "llm-d.ai/role=decode",
                "-c", "modelserver", "--tail=120", "--prefix=true",
            ]),
            "calibrated_peak_prefill_throughput": execution.get("calibrated_peak_prefill_throughput"),
            "calibration_output": execution.get("calibration_output"),
        }

    async def _calibrate_peak_prefill_throughput(self, namespace: str, model: str, chunk_size: int) -> int:
        if not model:
            raise ValueError("model name could not be derived from the deployed modelserver manifest")
        environment = {
            **os.environ,
            **(self._environment or {}),
            "GUIDE_NAME": _RELEASE_NAME,
            "NAMESPACE": namespace,
            # Measure the exact same modelserver pods while bypassing EPP. This avoids
            # using the uncalibrated affinity threshold to calibrate itself.
            "VLLM_ENDPOINT": f"http://{_RELEASE_NAME}-baseline.{namespace}.svc:8000",
            "MODEL_NAME": model,
            "CHUNK_SIZE": str(chunk_size),
        }
        process = await asyncio.create_subprocess_exec(
            "bash", str(self._calibration_script),
            env=environment,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=max(360, self._timeout))
        except TimeoutError as error:
            process.kill()
            await process.wait()
            raise RuntimeError("upstream calibration Job timed out") from error
        output = (stdout + b"\n" + stderr).decode(errors="replace")
        if process.returncode:
            raise RuntimeError(output[-4000:].strip() or "upstream calibration recipe failed")
        measured = self._extract_peak_prefill_throughput(output)
        if measured is None:
            raise RuntimeError("upstream calibration recipe emitted no valid PEAK_PREFILL_THROUGHPUT value")
        return measured

    @staticmethod
    def _extract_peak_prefill_throughput(output: str) -> int | None:
        """Read either the recipe's machine or human-readable success output.

        ``calibrate.sh`` captures the Job's ``PEAK_PREFILL_THROUGHPUT=<n>`` line
        in a shell variable, so that machine-readable line is not forwarded to
        the script's stdout.  The wrapper prints only the human-readable
        ``Measured peakPrefillThroughput = <n> tokens/sec`` summary.
        """
        matches = re.findall(
            r"(?m)^(?:PEAK_PREFILL_THROUGHPUT=|\s*Measured peakPrefillThroughput\s*=\s*)(\d+)(?:\s+tokens/sec)?\s*$",
            output,
        )
        if not matches or int(matches[-1]) <= 0:
            return None
        return int(matches[-1])

    async def _apply_calibrated_router_values(self, execution: dict[str, Any], measured: int) -> None:
        source_path = Path(str(execution.get("router_values_path") or ""))
        if not source_path.is_file():
            raise RuntimeError("deployed router values are unavailable for calibration update")
        calibrated_path = source_path.parent / "router-values-calibrated.yaml"
        calibrated_path.write_text(
            self._patched_router_values_content(
                source_path.read_text(encoding="utf-8"), str(execution.get("model") or ""), measured,
            ),
            encoding="utf-8",
        )
        helm = await asyncio.create_subprocess_exec(
            str(self._helm_path), "upgrade", "--install", _RELEASE_NAME, _ROUTER_CHART,
            "--namespace", execution["namespace"], "--version", _ROUTER_CHART_VERSION,
            "--values", str(self._router_base_values), "--values", str(calibrated_path),
            env=self._environment, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await helm.communicate()
        if helm.returncode:
            raise RuntimeError((stderr or stdout).decode(errors="replace").strip() or "router calibration upgrade failed")
        execution["router_values_path"] = str(calibrated_path)
        execution["calibration_output"] = f"PEAK_PREFILL_THROUGHPUT={measured}"

    async def stop(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        status, stdout, stderr = await self._runner([
            "kubectl", "scale", f"deployment/{_DECODE_DEPLOYMENT}", "--namespace", execution["namespace"], "--replicas=0",
        ])
        return {"stopped": status == 0, "output": stderr or stdout, "error": None}

    async def rollback(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact) -> dict[str, Any]:
        return await self.stop(execution, artifact)

    async def cleanup(self, execution: dict[str, Any], artifact: GuideDeploymentArtifact, *, force: bool = False) -> dict[str, Any]:
        helm = await asyncio.create_subprocess_exec(
            str(self._helm_path), "uninstall", _RELEASE_NAME, "--namespace", execution["namespace"],
            env=self._environment, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        await helm.communicate()
        status, stdout, stderr = await self._runner([
            "kubectl", "delete", "namespace", execution["namespace"], "--ignore-not-found=true",
        ])
        if artifact.manifest_ref:
            shutil.rmtree(Path(artifact.manifest_ref).parent, ignore_errors=True)
        return {"cleaned_up": status == 0, "output": stdout, "error": stderr or None}

    async def _kustomize_build(self, source: Path) -> list[dict[str, Any]]:
        process = await asyncio.create_subprocess_exec(
            "kubectl", "kustomize", str(source), env=self._environment,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await process.communicate()
        if process.returncode:
            raise ValueError(f"Kustomize render failed for {source}: {stderr.decode(errors='replace').strip()}")
        return [item for item in yaml.safe_load_all(stdout) if isinstance(item, dict)]

    def _resolve_router_values(self, artifact: GuideDeploymentArtifact) -> Path:
        directory = Path(artifact.manifest_ref or "").parent
        override_path = directory / "router-values-override.yaml"
        if override_path.is_file():
            return override_path
        patched_path = directory / "router-values-patched.yaml"
        if patched_path.is_file():
            return patched_path
        # Raw modelserver-manifest upload (Configuration's `officialGuide.
        # renderedManifest` path): `render()` above never ran, so derive the
        # served model directly from the uploaded Deployment and still patch
        # the EPP's `token-producer.modelName` to match it -- a mismatch is a
        # hard failure per the Guide's own README, not just a perf regression.
        try:
            model = self._extract_model_name(Path(artifact.manifest_ref or "").read_text(encoding="utf-8"))
        except OSError:
            model = None
        if model:
            patched_path.write_text(self._patched_router_values(model, None), encoding="utf-8")
            return patched_path
        return self._router_values

    def _patched_router_values(self, model: str, peak_prefill_throughput: int | None) -> str:
        return self._patched_router_values_content(
            self._router_values.read_text(encoding="utf-8"), model, peak_prefill_throughput,
        )

    @staticmethod
    def _patched_router_values_content(content: str, model: str, peak_prefill_throughput: int | None) -> str:
        base = yaml.safe_load(content)
        # Public models do not require an HF secret. Configuration deliberately
        # does not copy/create one in that case, so the EPP must not remain in
        # CreateContainerConfigError merely because the optional token is absent.
        for environment in base.get("router", {}).get("epp", {}).get("env", []):
            secret_ref = (environment.get("valueFrom") or {}).get("secretKeyRef")
            if environment.get("name") == "HF_TOKEN" and isinstance(secret_ref, dict):
                secret_ref["optional"] = True
        plugins_file = base["router"]["epp"]["pluginsConfigFile"]
        plugins_config = yaml.safe_load(base["router"]["epp"]["pluginsCustomConfig"][plugins_file])
        token_producer = next(item for item in plugins_config["plugins"] if item["type"] == "token-producer")
        token_producer["parameters"]["modelName"] = model
        if peak_prefill_throughput is not None:
            affinity_filter = next(
                item for item in plugins_config["plugins"] if item["type"] == "prefix-cache-affinity-filter"
            )
            affinity_filter["parameters"]["peakPrefillThroughput"] = peak_prefill_throughput
        base["router"]["epp"]["pluginsCustomConfig"][plugins_file] = yaml.safe_dump(plugins_config, sort_keys=False)
        return yaml.safe_dump(base, sort_keys=False)

    @staticmethod
    def _extract_calibration_chunk_size(manifest_text: str) -> int:
        max_num_batched_tokens = 8192
        max_model_len: int | None = None
        for document in yaml.safe_load_all(manifest_text):
            if not isinstance(document, dict) or document.get("kind") != "Deployment":
                continue
            containers = document.get("spec", {}).get("template", {}).get("spec", {}).get("containers", [])
            for container in containers:
                if container.get("name") != "modelserver":
                    continue
                args = container.get("args") or []
                for index, argument in enumerate(args):
                    match = re.fullmatch(r"--max-num-batched-tokens=(\d+)", str(argument))
                    if match:
                        max_num_batched_tokens = int(match.group(1))
                    if argument == "--max-num-batched-tokens" and index + 1 < len(args):
                        max_num_batched_tokens = int(args[index + 1])
                    model_len_match = re.fullmatch(r"--max-model-len=(\d+)", str(argument))
                    if model_len_match:
                        max_model_len = int(model_len_match.group(1))
                    if argument == "--max-model-len" and index + 1 < len(args):
                        max_model_len = int(args[index + 1])
        # Calibration requests one output token, so the fresh prefill prompt must retain one
        # context token. This makes run1's max-model-len=6000 valid instead of sending 8192.
        return min(max_num_batched_tokens, max_model_len - 1) if max_model_len else max_num_batched_tokens

    @staticmethod
    def _extract_model_name(manifest_text: str) -> str | None:
        for document in yaml.safe_load_all(manifest_text):
            if not isinstance(document, dict) or document.get("kind") != "Deployment":
                continue
            containers = document.get("spec", {}).get("template", {}).get("spec", {}).get("containers", [])
            for container in containers:
                if container.get("name") != "modelserver":
                    continue
                args = container.get("args") or []
                for index, argument in enumerate(args):
                    raw_config = (
                        args[index + 1]
                        if argument == "--kv-events-config" and index + 1 < len(args)
                        else str(argument).removeprefix("--kv-events-config=")
                        if str(argument).startswith("--kv-events-config=")
                        else None
                    )
                    if raw_config is None:
                        continue
                    try:
                        kv_events = yaml.safe_load(raw_config)
                    except yaml.YAMLError:
                        continue
                    topic = str(kv_events.get("topic") or "") if isinstance(kv_events, dict) else ""
                    if topic.startswith("kv@") and topic.count("@") >= 2:
                        return topic.split("@", 2)[-1]
                if args and isinstance(args[0], str) and "/" in args[0] and args[0] != "/model-cache":
                    return args[0]
        return None

    def _parameters(self, overrides: dict[str, Any]) -> dict[str, Any]:
        model = overrides.get("model") or {}
        decode = overrides.get("decode") or overrides.get("serving") or {}
        runtime = overrides.get("runtime") or {}
        router = overrides.get("router") or {}
        if not isinstance(model.get("name"), str) or not model["name"]:
            raise ValueError("precise-prefix-cache-routing requires model.name")
        if not isinstance(runtime.get("image"), str) or ":" not in runtime["image"]:
            raise ValueError("precise-prefix-cache-routing requires a tagged runtime.image")
        replicas, tensor_parallel = decode.get("replicaCount"), decode.get("tensorParallelSize")
        if not isinstance(replicas, int) or replicas < 1 or not isinstance(tensor_parallel, int) or tensor_parallel < 1:
            raise ValueError("precise-prefix-cache-routing requires positive decode replicaCount and tensorParallelSize")
        peak_prefill_throughput = router.get("peakPrefillThroughput")
        if peak_prefill_throughput is not None and (
            not isinstance(peak_prefill_throughput, (int, float)) or peak_prefill_throughput <= 0
        ):
            raise ValueError("router.peakPrefillThroughput must be a positive number")
        router_values_override = router.get("valuesOverride")
        if router_values_override is not None and not isinstance(router_values_override, str):
            raise ValueError("router.valuesOverride must be a YAML string")
        mount_path = runtime.get("mountPath") or ""
        if not isinstance(mount_path, str) or (mount_path and not mount_path.startswith("/")):
            raise ValueError("runtime.mountPath must be an absolute host path")
        return {
            "model": model["name"], "image": runtime["image"], "mount_path": mount_path,
            "replicas": replicas, "tensor_parallel_size": tensor_parallel,
            "max_model_len": decode.get("maxModelLen"),
            "gpu_memory_utilization": decode.get("gpuMemoryUtilization"),
            "environment": runtime.get("environment") if isinstance(runtime.get("environment"), dict) else {},
            "custom_parameters": overrides.get("customParameters") or [],
            "peak_prefill_throughput": (
                int(peak_prefill_throughput) if peak_prefill_throughput is not None else None
            ),
            "router_values_override": router_values_override,
        }

    @staticmethod
    def _patch_modelserver(documents: list[dict[str, Any]], parameters: dict[str, Any]) -> None:
        deployment = next((item for item in documents if item.get("kind") == "Deployment"), None)
        claim = next((item for item in documents if item.get("kind") == "ResourceClaimTemplate"), None)
        if deployment is None or claim is None:
            raise ValueError("rendered precise-prefix-cache-routing overlay is missing Deployment or ResourceClaimTemplate")
        deployment["spec"]["replicas"] = parameters["replicas"]
        container = next(
            item for item in deployment["spec"]["template"]["spec"]["containers"] if item["name"] == "modelserver"
        )
        args = list(container.get("args") or [])
        resolved_mount = parameters.get("resolved_mount")
        active_model_source = resolved_mount["model_source"] if resolved_mount else ("shared-path" if parameters["mount_path"] else None)
        args[0] = "/model-cache" if active_model_source == "shared-path" else parameters["model"]
        for index, argument in enumerate(args):
            config_index = index + 1 if argument == "--kv-events-config" else index
            raw_config = (
                args[config_index]
                if argument == "--kv-events-config" and config_index < len(args)
                else str(argument).removeprefix("--kv-events-config=")
                if str(argument).startswith("--kv-events-config=")
                else None
            )
            if raw_config is None:
                continue
            try:
                kv_events = yaml.safe_load(raw_config)
            except yaml.YAMLError:
                continue
            if isinstance(kv_events, dict):
                kv_events["topic"] = f"kv@$(POD_IP):$(POD_PORT)@{parameters['model']}"
                serialized = yaml.safe_dump(kv_events, default_flow_style=True).strip()
                args[config_index] = (
                    serialized if argument == "--kv-events-config" else f"--kv-events-config={serialized}"
                )
        args = _set_argument(args, "tensor-parallel-size", parameters["tensor_parallel_size"])
        if parameters["max_model_len"]:
            args = _set_argument(args, "max-model-len", parameters["max_model_len"])
        if parameters["gpu_memory_utilization"]:
            args = _set_argument(args, "gpu-memory-utilization", parameters["gpu_memory_utilization"])
        environment = list(container.get("env") or [])
        for custom in parameters["custom_parameters"]:
            if custom.get("target") not in {"decode", "both"}:
                continue
            if custom.get("kind") == "argument":
                args = _set_argument(args, custom["name"], custom["value"])
            else:
                environment = _set_environment(environment, custom["name"], custom["value"])
        for name, value in parameters["environment"].items():
            if value:
                environment = _set_environment(environment, name, value)
        container["args"] = args
        container["env"] = environment
        container["image"] = parameters["image"]
        claim["spec"]["spec"]["devices"]["requests"][0]["exactly"]["count"] = parameters["tensor_parallel_size"]
        if resolved_mount is not None:
            pod_spec = deployment["spec"]["template"]["spec"]
            pod_spec.setdefault("volumes", []).append(
                {"name": "model-cache", **resolved_mount["volume_source"]}
            )
            container.setdefault("volumeMounts", []).append(
                {"name": "model-cache", "mountPath": resolved_mount["mount_path"], "readOnly": resolved_mount["read_only"]}
            )
        elif parameters["mount_path"]:
            pod_spec = deployment["spec"]["template"]["spec"]
            pod_spec.setdefault("volumes", []).append(
                {"name": "model-cache", "hostPath": {"path": parameters["mount_path"], "type": "DirectoryOrCreate"}}
            )
            container.setdefault("volumeMounts", []).append(
                {"name": "model-cache", "mountPath": "/model-cache", "readOnly": True}
            )

    def _namespace(self, context: dict[str, Any]) -> str:
        namespace = str(context.get("namespace") or "")
        if not namespace.startswith(self._namespace_prefix) or namespace == self._namespace_prefix:
            raise ValueError("deployment namespace is outside the configured allowlist")
        return namespace


def _set_argument(args: list[str], name: str, value: object) -> list[str]:
    prefix = f"--{name}="
    if any(item.startswith(prefix) for item in args):
        return [f"{prefix}{value}" if item.startswith(prefix) else item for item in args]
    return [*args, f"{prefix}{value}"]


def _set_environment(items: list[dict[str, Any]], name: str, value: object) -> list[dict[str, Any]]:
    if any(item.get("name") == name for item in items):
        return [{"name": name, "value": value} if item.get("name") == name else item for item in items]
    return [*items, {"name": name, "value": value}]
