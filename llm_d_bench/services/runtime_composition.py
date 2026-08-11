"""Explicit environment composition for the sandbox Evaluate runtime."""

from __future__ import annotations

import asyncio
import json
import os
import re
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.error import HTTPError
from urllib.parse import urlparse
from urllib.request import Request, urlopen

from llm_d_bench.core.run_models import stable_hash
from llm_d_bench.deploy.service import GuideAdapterDeploymentService
from llm_d_bench.services.evaluate_executor import DeploymentServiceRunCaseExecutor, RunCaseExecutor
from llm_d_bench.services.guide_adapter import GuideDefinition
from llm_d_bench.services.guide_catalog import GuideCatalog
from llm_d_bench.services.kubernetes_guide_adapter import KubernetesExecutionPolicy, KubernetesGuideAdapter
from llm_d_bench.services.optimized_baseline_guide_adapter import (
    OptimizedBaselineGuideAdapter,
    OptimizedBaselineGuidePolicy,
)
from llm_d_bench.services.sandbox_suite_runtime import BenchmarkScenarioClient, SandboxSuiteRuntimeBuilder
from llm_d_bench.services.suite_runtime import SuiteRuntime


class RuntimeConfigurationError(ValueError):
    """Raised when an explicitly enabled runtime has invalid configuration."""


@dataclass(frozen=True)
class RegisteredGuideRuntime:
    """Immutable deployment metadata for one server-approved Evaluate Guide."""

    guide_id: str
    source_ref: str
    content_hash: str
    maturity: str
    manifest_path: Path
    variant: str | None = None
    readiness_deployment_name: str | None = None
    endpoint_service_name: str | None = None
    endpoint_service_port: int | None = None
    adapter_type: str = "kubernetes"
    guide_root: Path | None = None
    router_values_path: Path | None = None
    direct_service_path: Path | None = None
    harness_model_pvc_path: Path | None = None
    router_chart: str | None = None
    router_chart_version: str | None = None
    router_release_name: str | None = None
    model_id: str | None = None
    supported_model_ids: tuple[str, ...] = ()
    proxy_environment: dict[str, str] | None = None


@dataclass(frozen=True)
class CommandEvidence:
    """Non-secret command outcome retained as an execution evidence reference."""

    operation: str
    namespace: str
    status: int
    timed_out: bool
    output_checksum: str


@dataclass(frozen=True)
class RuntimeEnvironment:
    manifest_root: Path
    kubectl_path: Path
    helm_path: Path | None
    namespace_prefix: str
    benchmark_endpoint_url: str | None
    benchmark_authorization_file: Path | None
    llmdbenchmark_root: Path | None
    llmdbenchmark_version: str | None
    retain_namespace_on_failure: bool
    readiness_timeout_seconds: int
    benchmark_timeout_seconds: int
    command_timeout_seconds: int
    guides: tuple[RegisteredGuideRuntime, ...]

    @classmethod
    def from_environment(cls, environ: Mapping[str, str] | None = None) -> RuntimeEnvironment | None:
        values = os.environ if environ is None else environ
        if values.get("LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED", "").lower() not in {"1", "true", "yes"}:
            return None

        required = (
            "LLM_D_BENCH_GUIDE_MANIFEST_ROOT",
            "LLM_D_BENCH_KUBECTL_PATH",
            "LLM_D_BENCH_NAMESPACE_PREFIX",
        )
        missing = [name for name in required if not values.get(name)]
        if missing:
            raise RuntimeConfigurationError(f"missing runtime configuration: {', '.join(missing)}")

        manifest_root = Path(values["LLM_D_BENCH_GUIDE_MANIFEST_ROOT"]).resolve()
        kubectl_path = Path(values["LLM_D_BENCH_KUBECTL_PATH"]).resolve()
        if not kubectl_path.is_absolute() or not kubectl_path.is_file() or not os.access(kubectl_path, os.X_OK):
            raise RuntimeConfigurationError("LLM_D_BENCH_KUBECTL_PATH must be an executable absolute path")
        helm_path = _optional_executable_file(values, "LLM_D_BENCH_HELM_PATH")

        llmdbenchmark_root = _optional_directory(values, "LLM_D_BENCH_LLMD_BENCHMARK_ROOT")
        llmdbenchmark_version = values.get("LLM_D_BENCH_LLMD_BENCHMARK_VERSION")
        endpoint_url = values.get("LLM_D_BENCH_BENCHMARK_ENDPOINT_URL")
        if llmdbenchmark_root is not None:
            if not llmdbenchmark_version:
                raise RuntimeConfigurationError(
                    "LLM_D_BENCH_LLMD_BENCHMARK_VERSION is required for local llm-d-benchmark"
                )
            _validate_llmdbenchmark_checkout(llmdbenchmark_root, llmdbenchmark_version)
            if endpoint_url:
                raise RuntimeConfigurationError("local llm-d-benchmark mode cannot configure a benchmark endpoint")
            authorization_file = None
        else:
            if not endpoint_url:
                raise RuntimeConfigurationError(
                    "configure LLM_D_BENCH_BENCHMARK_ENDPOINT_URL or LLM_D_BENCH_LLMD_BENCHMARK_ROOT"
                )
            parsed_endpoint = urlparse(endpoint_url)
            if parsed_endpoint.scheme not in {"http", "https"} or not parsed_endpoint.netloc:
                raise RuntimeConfigurationError("LLM_D_BENCH_BENCHMARK_ENDPOINT_URL must be an absolute HTTP(S) URL")
            authorization_file = _optional_readable_file(values, "LLM_D_BENCH_BENCHMARK_AUTHORIZATION_FILE")

        namespace_prefix = values["LLM_D_BENCH_NAMESPACE_PREFIX"]
        if not namespace_prefix.endswith("-") or not namespace_prefix.replace("-", "").isalnum():
            raise RuntimeConfigurationError(
                "LLM_D_BENCH_NAMESPACE_PREFIX must be a lowercase alphanumeric prefix ending in '-'"
            )

        guides = _load_registered_guides(values, manifest_root)
        return cls(
            manifest_root=manifest_root,
            kubectl_path=kubectl_path,
            helm_path=helm_path,
            namespace_prefix=namespace_prefix,
            benchmark_endpoint_url=endpoint_url.rstrip("/") if endpoint_url else None,
            benchmark_authorization_file=authorization_file,
            llmdbenchmark_root=llmdbenchmark_root,
            llmdbenchmark_version=llmdbenchmark_version,
            retain_namespace_on_failure=False,
            readiness_timeout_seconds=_positive_integer(values, "LLM_D_BENCH_READINESS_TIMEOUT_SECONDS", 300),
            benchmark_timeout_seconds=_positive_integer(values, "LLM_D_BENCH_BENCHMARK_TIMEOUT_SECONDS", 120),
            command_timeout_seconds=_positive_integer(values, "LLM_D_BENCH_KUBECTL_TIMEOUT_SECONDS", 120),
            guides=guides,
        )


class RestrictedKubectlRunner:
    """Run only the command shapes required by the registered Kubernetes adapter."""

    def __init__(self, kubectl_path: Path, namespace_prefix: str, timeout_seconds: int = 120) -> None:
        self._kubectl_path = kubectl_path
        self._namespace_prefix = namespace_prefix
        self._timeout_seconds = timeout_seconds
        self._evidence: list[CommandEvidence] = []

    async def __call__(self, command: list[str]) -> tuple[int, str, str]:
        self._validate(command)
        process = await asyncio.create_subprocess_exec(
            str(self._kubectl_path),
            *command[1:],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=self._timeout_seconds)
        except TimeoutError:
            process.kill()
            await process.communicate()
            self._record_evidence(command, 124, "kubectl command timed out", timed_out=True)
            return 124, "", "kubectl command timed out"
        safe_stdout = _redact_output(stdout)
        safe_stderr = _redact_output(stderr)
        self._record_evidence(command, process.returncode, f"{safe_stdout}\n{safe_stderr}")
        return process.returncode, safe_stdout, safe_stderr

    def take_evidence_refs(self) -> list[str]:
        """Return and clear structured evidence refs without exposing command output."""
        refs = [f"command-evidence://{stable_hash(evidence.__dict__)}" for evidence in self._evidence]
        self._evidence.clear()
        return refs

    def _validate(self, command: list[str]) -> None:
        has_kubeconfig = any("=" in item and item.startswith("--kubeconfig") for item in command)
        if not command or command[0] != "kubectl" or has_kubeconfig:
            raise RuntimeConfigurationError("unsupported Kubernetes command")
        namespace_operation = tuple(command[:3])
        is_namespace_command = namespace_operation in {
            ("kubectl", "create", "namespace"),
            ("kubectl", "delete", "namespace"),
        } and len(command) == 4
        is_async_namespace_delete = namespace_operation == ("kubectl", "delete", "namespace") and command[4:] == [
            "--wait=false"
        ]
        is_namespace_command = is_namespace_command or is_async_namespace_delete
        namespace = command[3] if is_namespace_command else _argument_after(command, "--namespace")
        if namespace is None or not namespace.startswith(self._namespace_prefix) or namespace == self._namespace_prefix:
            raise RuntimeConfigurationError("Kubernetes command namespace is outside the configured allowlist")
        diagnostics_commands = {
            ("kubectl", "get", "pods", "--namespace", namespace, "-o", "wide"),
            ("kubectl", "get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"),
            (
                "kubectl", "logs", "--namespace", namespace, "-l", "llm-d.ai/role=decode",
                "-c", "modelserver", "--tail=120",
            ),
        }
        if tuple(command) in diagnostics_commands:
            return
        allowed = {
            ("apply", "--namespace"),
            ("get", "service"),
            ("rollout", "status"),
            ("rollout", "undo"),
            ("set", "env"),
            ("create", "namespace"),
            ("delete", "namespace"),
        }
        if tuple(command[1:3]) not in allowed:
            raise RuntimeConfigurationError("Kubernetes command operation is outside the configured allowlist")

    def _record_evidence(self, command: list[str], status: int, output: str, *, timed_out: bool = False) -> None:
        is_namespace_command = tuple(command[:3]) in {
            ("kubectl", "create", "namespace"),
            ("kubectl", "delete", "namespace"),
        }
        namespace = command[3] if is_namespace_command else _argument_after(command, "--namespace")
        self._evidence.append(
            CommandEvidence(
                operation=" ".join(command[1:3]),
                namespace=namespace or "",
                status=status,
                timed_out=timed_out,
                output_checksum=stable_hash({"output": output}),
            )
        )


class RegisteredGuideCommandRunner:
    """Execute only the registered optimized-baseline Helm/Kustomize command plan."""

    def __init__(
        self,
        kubectl_path: Path,
        helm_path: Path,
        namespace_prefix: str,
        guide: RegisteredGuideRuntime,
        timeout_seconds: int,
        rendered_overlay_root: Path,
    ) -> None:
        self._kubectl = RestrictedKubectlRunner(kubectl_path, namespace_prefix, timeout_seconds)
        self._helm_path = helm_path
        self._namespace_prefix = namespace_prefix
        self._guide = guide
        self._timeout_seconds = timeout_seconds
        self._rendered_overlay_root = rendered_overlay_root.resolve()
        self._evidence: list[CommandEvidence] = []

    async def __call__(self, command: list[str]) -> tuple[int, str, str]:
        if command and command[0] == "kubectl":
            self._validate_kustomize(command)
            result = await self._kubectl(command)
            self._evidence.extend(self._take_kubectl_evidence())
            return result
        self._validate_helm(command)
        process = await asyncio.create_subprocess_exec(
            str(self._helm_path),
            *command[1:],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=self._timeout_seconds)
        except TimeoutError:
            process.kill()
            await process.communicate()
            self._record(command, 124, "helm command timed out", timed_out=True)
            return 124, "", "helm command timed out"
        safe_stdout, safe_stderr = _redact_output(stdout), _redact_output(stderr)
        self._record(command, process.returncode, f"{safe_stdout}\n{safe_stderr}")
        return process.returncode, safe_stdout, safe_stderr

    def take_evidence_refs(self) -> list[str]:
        refs = [f"command-evidence://{stable_hash(item.__dict__)}" for item in self._evidence]
        self._evidence.clear()
        return refs

    async def create_model_secret(self, namespace: str, token_file: Path) -> None:
        expected_token_file = Path.home() / ".cache" / "huggingface" / "token"
        is_allowed = (
            token_file == expected_token_file
            and token_file.is_file()
            and namespace.startswith(self._namespace_prefix)
        )
        if not is_allowed:
            raise RuntimeConfigurationError("model secret provisioning is outside the registered Guide plan")
        create = await asyncio.create_subprocess_exec(
            str(self._kubectl._kubectl_path),
            "create",
            "secret",
            "generic",
            "llm-d-hf-token",
            "--namespace",
            namespace,
            f"--from-file=HF_TOKEN={token_file}",
            "--dry-run=client",
            "--output=yaml",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        secret_yaml, stderr = await create.communicate()
        if create.returncode != 0:
            self._record(["kubectl", "create", "secret"], create.returncode, _redact_output(stderr))
            raise RuntimeError("host Hugging Face token could not be converted to a Kubernetes Secret")
        apply = await asyncio.create_subprocess_exec(
            str(self._kubectl._kubectl_path),
            "apply",
            "--namespace",
            namespace,
            "--filename=-",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await apply.communicate(secret_yaml)
        self._record(
            ["kubectl", "apply", "secret"],
            apply.returncode,
            f"{_redact_output(stdout)}\n{_redact_output(stderr)}",
        )
        if apply.returncode != 0:
            raise RuntimeError("host Hugging Face token could not be applied as a Kubernetes Secret")

    def _validate_kustomize(self, command: list[str]) -> None:
        namespace = command[3] if tuple(command[:3]) in {
            ("kubectl", "create", "namespace"),
            ("kubectl", "delete", "namespace"),
        } else _argument_after(command, "--namespace")
        if namespace is None or not namespace.startswith(self._namespace_prefix):
            raise RuntimeConfigurationError("Kubernetes command namespace is outside the configured allowlist")
        rollout = (
            "kubectl",
            "rollout",
            "status",
            f"deployment/{self._guide.readiness_deployment_name}",
            "--namespace",
            namespace,
        )
        rendered_overlay = _argument_after(command, "--kustomize")
        allowed = {
            ("kubectl", "apply", "--namespace", namespace, "--filename", str(self._guide.direct_service_path)),
            ("kubectl", "apply", "--namespace", namespace, "--filename", str(self._guide.harness_model_pvc_path)),
            (
                "kubectl",
                "set",
                "env",
                f"deployment/{self._guide.readiness_deployment_name}",
                "--namespace",
                namespace,
                *[
                    f"{key}={value}"
                    for key, value in sorted((self._guide.proxy_environment or {}).items())
                ],
            ),
            rollout,
            ("kubectl", "create", "namespace", namespace),
            ("kubectl", "delete", "namespace", namespace, "--wait=false"),
            ("kubectl", "get", "pods", "--namespace", namespace, "-o", "wide"),
            ("kubectl", "get", "events", "--namespace", namespace, "--sort-by=.lastTimestamp"),
            (
                "kubectl", "logs", "--namespace", namespace, "-l", "llm-d.ai/role=decode",
                "-c", "modelserver", "--tail=120",
            ),
        }
        if rendered_overlay is not None:
            path = Path(rendered_overlay).resolve()
            if path.is_dir() and path.is_relative_to(self._rendered_overlay_root):
                allowed.add(("kubectl", "apply", "--namespace", namespace, "--kustomize", str(path)))
        prefix = tuple(command[: len(command) - 1]) if command[-1].startswith("--timeout=") else tuple(command)
        if prefix not in allowed:
            raise RuntimeConfigurationError("Kubernetes command operation is outside the registered Guide plan")

    def _validate_helm(self, command: list[str]) -> None:
        namespace = _argument_after(command, "--namespace")
        if namespace is None or not namespace.startswith(self._namespace_prefix):
            raise RuntimeConfigurationError("Helm command namespace is outside the configured allowlist")
        install = [
            "helm", "upgrade", "--install", self._guide.router_release_name or "", self._guide.router_chart or "",
            "--namespace", namespace, "--version", self._guide.router_chart_version or "", "--values",
            str(self._guide.router_values_path),
        ]
        uninstall = ["helm", "uninstall", self._guide.router_release_name or "", "--namespace", namespace]
        if command != install and command != uninstall:
            raise RuntimeConfigurationError("Helm command operation is outside the registered Guide plan")

    def _take_kubectl_evidence(self) -> list[CommandEvidence]:
        refs = self._kubectl.take_evidence_refs()
        return [CommandEvidence("kubectl", "", 0, False, stable_hash({"ref": ref})) for ref in refs]

    def _record(self, command: list[str], status: int, output: str, *, timed_out: bool = False) -> None:
        namespace = _argument_after(command, "--namespace") or ""
        self._evidence.append(
            CommandEvidence(
                " ".join(command[1:3]), namespace, status, timed_out, stable_hash({"output": output})
            )
        )


class HttpBenchmarkScenarioClient(BenchmarkScenarioClient):
    """Post normalized benchmark input to a configured, non-user-controlled endpoint."""

    def __init__(self, endpoint_url: str, timeout_seconds: int, authorization_file: Path | None = None) -> None:
        self._endpoint_url = endpoint_url
        self._timeout_seconds = timeout_seconds
        self._authorization_file = authorization_file

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        payload = {
            "endpoint_url": kwargs["endpoint_url"],
            "model_name": kwargs["model_name"],
            "scenario": kwargs["scenario"],
            "warmup_seconds": kwargs["warmup_seconds"],
            "benchmark_tool": kwargs["benchmark_tool"],
        }
        return await asyncio.to_thread(self._post, payload)

    def _post(self, payload: dict[str, Any]) -> dict[str, Any]:
        headers = {"Content-Type": "application/json"}
        if self._authorization_file is not None:
            authorization = self._authorization_file.read_text(encoding="utf-8").strip()
            if not authorization:
                raise RuntimeError("benchmark authorization secret is empty")
            headers["Authorization"] = authorization
        request = Request(  # noqa: S310 -- URL is validated deployment configuration
            self._endpoint_url,
            data=json.dumps(payload, separators=(",", ":")).encode(),
            headers=headers,
            method="POST",
        )
        try:
            with urlopen(request, timeout=self._timeout_seconds) as response:  # noqa: S310 -- endpoint is validated deployment configuration
                body = json.loads(response.read().decode())
        except HTTPError as error:
            detail = error.read().decode(errors="replace")[:1_024]
            raise RuntimeError(f"benchmark endpoint returned HTTP {error.code}: {detail}") from error
        return _validate_benchmark_response(body)


class LocalLlmdBenchmarkScenarioClient(BenchmarkScenarioClient):
    """Run the pinned local llm-d-benchmark CLI against a sandbox deployment."""

    _SPEC = "guides/optimized-baseline"
    _HARNESS_PROXY_ENVIRONMENT = (
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
    )
    _RESULTS_DIRECTORY = ".sandbox-evaluate-results"
    _PROFILE_DIRECTORY = Path("workload/profiles/inference-perf")

    def __init__(self, root: Path, version: str, timeout_seconds: int) -> None:
        self._root = root
        self._version = version
        self._timeout_seconds = timeout_seconds
        self._executable = root / ".venv" / "bin" / "llmdbenchmark"

    async def run(self, **kwargs: Any) -> dict[str, Any]:
        namespace = kwargs.get("benchmark_namespace")
        if not isinstance(namespace, str) or not namespace:
            raise RuntimeError("local llm-d-benchmark requires the sandbox deployment namespace")
        workspace = self._root / self._RESULTS_DIRECTORY / namespace
        workspace.mkdir(parents=True, exist_ok=True)
        profile = self._profile_file(kwargs.get("scenario"))
        command = [
            str(self._executable), "--spec", self._SPEC, "run", "--namespace", namespace,
            "--workspace", str(workspace),
            "--endpoint-url", kwargs["endpoint_url"],
            "--model", kwargs["model_name"], "--harness", "inference-perf", "--workload", profile,
            "--wait-timeout", str(self._timeout_seconds),
            "--envvarspod", ",".join(self._HARNESS_PROXY_ENVIRONMENT),
        ]
        process = await asyncio.create_subprocess_exec(
            *command, cwd=str(self._root), env=os.environ.copy(), stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=self._timeout_seconds)
        except TimeoutError:
            process.kill()
            await process.communicate()
            raise RuntimeError("local llm-d-benchmark command timed out") from None
        output = f"{_redact_output(stdout)}\n{_redact_output(stderr)}"
        evidence_payload = {"version": self._version, "command": command, "output": output}
        evidence = f"llmdbenchmark-evidence://{stable_hash(evidence_payload)}"
        if process.returncode:
            raise RuntimeError(f"local llm-d-benchmark failed with exit code {process.returncode}: {output[:1024]}")
        metrics, summary_path = _load_llmdbenchmark_metrics(workspace)
        artifact_payload = {"root": str(self._root), "namespace": namespace, "summary": str(summary_path)}
        return {
            "metrics": metrics,
            "artifact_refs": [f"llmdbenchmark-local://{stable_hash(artifact_payload)}"],
            "evidence_refs": [evidence],
            "measurement_kind": "llmdbenchmark_harness",
        }

    def _profile_file(self, scenario: Any) -> str:
        if not isinstance(scenario, dict):
            raise RuntimeError("local llm-d-benchmark requires a registered workload profile")
        profile = scenario.get("profile_file")
        if not isinstance(profile, str) or not profile.endswith(".yaml") or Path(profile).name != profile:
            raise RuntimeError("local llm-d-benchmark workload profile is invalid")
        profile_path = self._root / self._PROFILE_DIRECTORY / profile
        template_path = profile_path.with_suffix(f"{profile_path.suffix}.in")
        if not profile_path.is_file() and not template_path.is_file():
            raise RuntimeError("local llm-d-benchmark workload profile is not registered")
        return profile


def _load_llmdbenchmark_metrics(workspace: Path) -> tuple[dict[str, float], Path]:
    summaries = sorted(workspace.glob("*/results/*/summary_lifecycle_metrics.json"))
    if len(summaries) != 1:
        raise RuntimeError("local llm-d-benchmark did not produce exactly one lifecycle summary")
    try:
        summary = json.loads(summaries[0].read_text(encoding="utf-8"))
        throughput = summary["successes"]["throughput"]
        latency = summary["successes"]["latency"]
        metrics = {
            "throughput_rps": _metric_number(throughput, "requests_per_sec"),
            "input_throughput_tps": _metric_number(throughput, "input_tokens_per_sec"),
            "output_throughput_tps": _metric_number(throughput, "output_tokens_per_sec"),
            "total_throughput_tps": _metric_number(throughput, "total_tokens_per_sec"),
        }
        for source, target in (
            ("request_latency", "request_latency"),
            ("time_to_first_token", "ttft"),
            ("time_per_output_token", "tpot"),
            ("inter_token_latency", "itl"),
        ):
            for percentile in ("median", "p90", "p95"):
                metrics[f"{target}_{'p50' if percentile == 'median' else percentile}_ms"] = (
                    _metric_number(latency[source], percentile) * 1_000
                )
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
        raise RuntimeError("local llm-d-benchmark lifecycle summary has an unsupported schema") from error
    return metrics, summaries[0]


def _metric_number(values: dict[str, Any], key: str) -> float:
    value = values[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{key} is not numeric")
    return float(value)


def build_runtime_from_environment(
    environ: Mapping[str, str] | None = None,
) -> tuple[SuiteRuntime, GuideCatalog] | None:
    """Build a runtime only when an operator has explicitly enabled every port."""
    settings = RuntimeEnvironment.from_environment(environ)
    if settings is None:
        return None

    runner = RestrictedKubectlRunner(
        settings.kubectl_path,
        settings.namespace_prefix,
        settings.command_timeout_seconds,
    )
    adapters = []
    for guide in settings.guides:
        definition = GuideDefinition(
            guide_id=guide.guide_id,
            source_ref=guide.source_ref,
            content_hash=guide.content_hash,
            maturity=guide.maturity,
            capabilities={
                "variant": guide.variant,
                "endpoint_service_name": guide.endpoint_service_name,
                "endpoint_service_port": guide.endpoint_service_port,
                "supported_model_ids": guide.supported_model_ids,
            },
        )
        if guide.adapter_type == "optimized-baseline-xpu":
            if settings.helm_path is None:
                raise RuntimeConfigurationError("LLM_D_BENCH_HELM_PATH is required for optimized-baseline-xpu")
            rendered_overlay_root = (
                (guide.guide_root or settings.manifest_root)
                / "guides"
                / ".llm-d-bench-rendered-overlays"
            )
            command_runner = RegisteredGuideCommandRunner(
                settings.kubectl_path,
                settings.helm_path,
                settings.namespace_prefix,
                guide,
                max(settings.command_timeout_seconds, settings.readiness_timeout_seconds),
                rendered_overlay_root,
            )
            adapters.append(
                OptimizedBaselineGuideAdapter(
                    definition,
                    command_runner,
                    policy=OptimizedBaselineGuidePolicy(
                        namespace_prefix=settings.namespace_prefix,
                        guide_root=guide.guide_root or settings.manifest_root,
                        overlay_path=guide.manifest_path,
                        router_values_path=guide.router_values_path or Path(),
                        direct_service_path=guide.direct_service_path or Path(),
                        harness_model_pvc_path=guide.harness_model_pvc_path or Path(),
                        router_chart=guide.router_chart or "",
                        router_chart_version=guide.router_chart_version or "",
                        router_release_name=guide.router_release_name or "",
                        model_deployment_name=guide.readiness_deployment_name or "",
                        direct_service_name=guide.endpoint_service_name or "",
                        model_id=guide.model_id or "",
                        supported_model_ids=guide.supported_model_ids,
                        model_token_file=Path.home() / ".cache" / "huggingface" / "token",
                        rendered_overlay_root=rendered_overlay_root,
                        proxy_environment=guide.proxy_environment or {},
                        readiness_timeout_seconds=settings.readiness_timeout_seconds,
                    ),
                )
            )
            continue
        adapters.append(
            KubernetesGuideAdapter(
                definition,
                guide.manifest_path,
                runner,
                policy=KubernetesExecutionPolicy(
                    namespace_prefix=settings.namespace_prefix,
                    readiness_timeout_seconds=settings.readiness_timeout_seconds,
                    readiness_deployment_name=guide.readiness_deployment_name,
                ),
            )
        )
    catalog = GuideCatalog(adapters)
    scenario_client: BenchmarkScenarioClient
    if settings.llmdbenchmark_root is not None:
        scenario_client = LocalLlmdBenchmarkScenarioClient(
            settings.llmdbenchmark_root, settings.llmdbenchmark_version or "", settings.benchmark_timeout_seconds
        )
    else:
        scenario_client = HttpBenchmarkScenarioClient(
            settings.benchmark_endpoint_url or "",
            settings.benchmark_timeout_seconds,
            settings.benchmark_authorization_file,
        )
    runtime = SandboxSuiteRuntimeBuilder(
        catalog,
        scenario_client,
        lambda _context, config: f"{settings.namespace_prefix}{config['config_id']}",
        retain_namespace_on_failure=settings.retain_namespace_on_failure,
    ).build()
    return runtime, catalog


def build_deployment_executor_from_environment(
    catalog: GuideCatalog,
    environ: Mapping[str, str] | None = None,
) -> RunCaseExecutor | None:
    """Build the optional deploy-module Evaluate executor from approved runtime ports."""
    values = os.environ if environ is None else environ
    if not _enabled(values, "LLM_D_BENCH_DEPLOY_MODULE_RUNTIME"):
        return None
    settings = RuntimeEnvironment.from_environment(values)
    if settings is None:
        raise RuntimeConfigurationError("deploy module runtime requires the Evaluate runtime")
    if settings.llmdbenchmark_root is not None:
        scenario_client: BenchmarkScenarioClient = LocalLlmdBenchmarkScenarioClient(
            settings.llmdbenchmark_root,
            settings.llmdbenchmark_version or "",
            settings.benchmark_timeout_seconds,
        )
    else:
        scenario_client = HttpBenchmarkScenarioClient(
            settings.benchmark_endpoint_url or "",
            settings.benchmark_timeout_seconds,
            settings.benchmark_authorization_file,
        )
    return DeploymentServiceRunCaseExecutor(
        GuideAdapterDeploymentService(
            catalog,
            lambda request: f"{settings.namespace_prefix}{request.provenance['guide_id']}",
        ),
        scenario_client,
        str(settings.llmdbenchmark_root) if settings.llmdbenchmark_root else None,
    )


def build_namespace_reclaimer_from_environment(
    environ: Mapping[str, str] | None = None,
) -> Callable[[set[str]], Awaitable[None]] | None:
    """Build the restart recovery reclaimer for namespaces owned by this runtime."""
    settings = RuntimeEnvironment.from_environment(environ)
    if settings is None:
        return None
    runner = RestrictedKubectlRunner(
        settings.kubectl_path,
        settings.namespace_prefix,
        settings.command_timeout_seconds,
    )

    async def reclaim(guide_ids: set[str]) -> None:
        for guide_id in sorted(guide_ids):
            namespace = f"{settings.namespace_prefix}{guide_id}"
            status, _stdout, stderr = await runner(["kubectl", "delete", "namespace", namespace, "--wait=false"])
            if status not in {0, 1}:
                raise RuntimeError(f"failed to reclaim namespace {namespace}: {stderr}")

    return reclaim


def _positive_integer(values: Mapping[str, str], name: str, default: int) -> int:
    value = values.get(name, str(default))
    try:
        parsed = int(value)
    except ValueError as error:
        raise RuntimeConfigurationError(f"{name} must be a positive integer") from error
    if parsed <= 0:
        raise RuntimeConfigurationError(f"{name} must be a positive integer")
    return parsed


def _enabled(values: Mapping[str, str], name: str) -> bool:
    return values.get(name, "").lower() in {"1", "true", "yes"}


def _optional_readable_file(values: Mapping[str, str], name: str) -> Path | None:
    value = values.get(name)
    if not value:
        return None
    path = Path(value).resolve()
    if not path.is_absolute() or not path.is_file() or not os.access(path, os.R_OK):
        raise RuntimeConfigurationError(f"{name} must be a readable absolute file path")
    return path


def _optional_directory(values: Mapping[str, str], name: str) -> Path | None:
    value = values.get(name)
    if not value:
        return None
    path = Path(value).resolve()
    if not path.is_absolute() or not path.is_dir():
        raise RuntimeConfigurationError(f"{name} must be an existing absolute directory path")
    return path


def _validate_llmdbenchmark_checkout(root: Path, expected_version: str) -> None:
    executable = root / ".venv" / "bin" / "llmdbenchmark"
    version_file = root / "llmdbenchmark" / "__init__.py"
    if not executable.is_file() or not os.access(executable, os.X_OK) or not version_file.is_file():
        raise RuntimeConfigurationError(
            "local llm-d-benchmark checkout must contain .venv/bin/llmdbenchmark and package metadata"
        )
    match = re.search(r'__version__\s*=\s*["\']([^"\']+)["\']', version_file.read_text(encoding="utf-8"))
    if match is None or match.group(1) != expected_version:
        raise RuntimeConfigurationError("local llm-d-benchmark checkout version does not match the registered version")
    spec = root / "config" / "specification" / "guides" / "optimized-baseline.yaml.j2"
    if not spec.is_file():
        raise RuntimeConfigurationError(
            "local llm-d-benchmark checkout is missing the registered optimized-baseline spec"
        )


def _optional_executable_file(values: Mapping[str, str], name: str) -> Path | None:
    value = values.get(name)
    if not value:
        return None
    path = Path(value).resolve()
    if not path.is_absolute() or not path.is_file() or not os.access(path, os.X_OK):
        raise RuntimeConfigurationError(f"{name} must be an executable absolute path")
    return path


def _load_registered_guides(
    values: Mapping[str, str],
    manifest_root: Path,
) -> tuple[RegisteredGuideRuntime, ...]:
    registry_file = _optional_readable_file(values, "LLM_D_BENCH_GUIDE_REGISTRY_FILE")
    if registry_file is None:
        entries: Any = [
            {
                "guide_id": values.get("LLM_D_BENCH_GUIDE_ID"),
                "source_ref": values.get("LLM_D_BENCH_GUIDE_SOURCE_REF"),
                "content_hash": values.get("LLM_D_BENCH_GUIDE_CONTENT_HASH"),
                "maturity": values.get("LLM_D_BENCH_GUIDE_MATURITY", "supported-core"),
                "manifest_path": values.get("LLM_D_BENCH_GUIDE_MANIFEST_PATH"),
                "readiness_deployment_name": values.get("LLM_D_BENCH_GUIDE_READINESS_DEPLOYMENT_NAME"),
            }
        ]
    else:
        try:
            entries = json.loads(registry_file.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise RuntimeConfigurationError("LLM_D_BENCH_GUIDE_REGISTRY_FILE must contain valid JSON") from error
    if not isinstance(entries, list) or not entries:
        raise RuntimeConfigurationError("Guide registry must be a non-empty JSON array")

    guides: list[RegisteredGuideRuntime] = []
    seen_ids: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            raise RuntimeConfigurationError("each Guide registry entry must be an object")
        required = ("guide_id", "source_ref", "content_hash", "manifest_path", "readiness_deployment_name")
        if any(not isinstance(entry.get(name), str) or not entry[name] for name in required):
            raise RuntimeConfigurationError(
                "each Guide registry entry requires guide_id, source_ref, content_hash, manifest_path, "
                "readiness_deployment_name"
            )
        if entry["guide_id"] in seen_ids:
            raise RuntimeConfigurationError("Guide registry contains duplicate guide_id")
        manifest_path = Path(entry["manifest_path"]).resolve()
        adapter_type = str(entry.get("adapter_type", "kubernetes"))
        manifest_is_valid = (
            manifest_path.is_dir() if adapter_type == "optimized-baseline-xpu" else manifest_path.is_file()
        )
        if not manifest_path.is_relative_to(manifest_root) or not manifest_is_valid:
            raise RuntimeConfigurationError("Guide registry manifest must be an existing artifact inside manifest root")
        endpoint_port = entry.get("endpoint_service_port")
        if endpoint_port is not None and (not isinstance(endpoint_port, int) or endpoint_port <= 0):
            raise RuntimeConfigurationError("Guide registry endpoint_service_port must be a positive integer")
        guide_root = None
        router_values_path = None
        direct_service_path = None
        harness_model_pvc_path = None
        proxy_environment = None
        supported_model_ids: tuple[str, ...] = ()
        if adapter_type == "optimized-baseline-xpu":
            required_adapter_fields = (
                "guide_root",
                "router_values_path",
                "direct_service_path",
                "harness_model_pvc_path",
                "router_chart",
                "router_chart_version",
                "router_release_name",
                "model_id",
            )
            if any(not isinstance(entry.get(name), str) or not entry[name] for name in required_adapter_fields):
                raise RuntimeConfigurationError(
                    "optimized-baseline-xpu registry entry is missing immutable adapter fields"
                )
            proxy_environment = entry.get("proxy_environment", {})
            if not isinstance(proxy_environment, dict) or not all(
                isinstance(key, str) and isinstance(value, str) for key, value in proxy_environment.items()
            ):
                raise RuntimeConfigurationError("optimized-baseline-xpu proxy_environment must be a string map")
            model_ids = entry.get("supported_model_ids", [entry["model_id"]])
            valid_model_ids = isinstance(model_ids, list) and model_ids and all(
                isinstance(model_id, str) and model_id for model_id in model_ids
            )
            if not valid_model_ids:
                raise RuntimeConfigurationError(
                    "optimized-baseline-xpu supported_model_ids must be a non-empty string list"
                )
            supported_model_ids = tuple(model_ids)
            guide_root = Path(entry["guide_root"]).resolve()
            router_values_path = Path(entry["router_values_path"]).resolve()
            direct_service_path = Path(entry["direct_service_path"]).resolve()
            harness_model_pvc_path = Path(entry["harness_model_pvc_path"]).resolve()
            approved_paths = (manifest_path, router_values_path)
            if (
                not guide_root.is_dir()
                or not all(path.is_file() or path.is_dir() for path in approved_paths)
                or not all(path.is_relative_to(guide_root) for path in approved_paths)
                or not direct_service_path.is_file()
                or not direct_service_path.is_relative_to(manifest_root)
                or not harness_model_pvc_path.is_file()
                or not harness_model_pvc_path.is_relative_to(manifest_root)
            ):
                raise RuntimeConfigurationError(
                    "optimized-baseline-xpu registry paths are outside approved roots or missing"
                )
        elif adapter_type != "kubernetes":
            raise RuntimeConfigurationError("Guide registry adapter_type is unsupported")
        guides.append(
            RegisteredGuideRuntime(
                guide_id=entry["guide_id"],
                source_ref=entry["source_ref"],
                content_hash=entry["content_hash"],
                maturity=str(entry.get("maturity", "supported-core")),
                manifest_path=manifest_path,
                variant=str(entry["variant"]) if entry.get("variant") else None,
                readiness_deployment_name=entry["readiness_deployment_name"],
                endpoint_service_name=str(entry["endpoint_service_name"])
                if entry.get("endpoint_service_name")
                else None,
                endpoint_service_port=endpoint_port,
                adapter_type=adapter_type,
                guide_root=guide_root,
                router_values_path=router_values_path,
                direct_service_path=direct_service_path,
                harness_model_pvc_path=harness_model_pvc_path,
                router_chart=str(entry["router_chart"]) if entry.get("router_chart") else None,
                router_chart_version=str(entry["router_chart_version"]) if entry.get("router_chart_version") else None,
                router_release_name=str(entry["router_release_name"]) if entry.get("router_release_name") else None,
                model_id=str(entry["model_id"]) if entry.get("model_id") else None,
                supported_model_ids=supported_model_ids,
                proxy_environment=proxy_environment,
            )
        )
        seen_ids.add(entry["guide_id"])
    return tuple(guides)


def _validate_benchmark_response(body: Any) -> dict[str, Any]:
    if not isinstance(body, dict):
        raise RuntimeError("benchmark endpoint returned a non-object response")
    metrics = body.get("metrics")
    if not isinstance(metrics, dict):
        raise RuntimeError("benchmark endpoint response must contain a metrics object")
    for reference_key in ("artifact_refs", "evidence_refs"):
        references = body.get(reference_key, [])
        if not isinstance(references, list) or not all(isinstance(reference, str) for reference in references):
            raise RuntimeError(f"benchmark endpoint {reference_key} must be a list of strings")
    measurement_kind = body.get("measurement_kind")
    if measurement_kind is not None and (not isinstance(measurement_kind, str) or not measurement_kind.strip()):
        raise RuntimeError("benchmark endpoint measurement_kind must be a non-empty string")
    return body


def _argument_after(command: list[str], argument: str) -> str | None:
    try:
        return command[command.index(argument) + 1]
    except (ValueError, IndexError):
        return None


def _redact_output(value: bytes) -> str:
    text = value.decode(errors="replace")
    text = re.sub(r"(?i)bearer\s+\S+", "Bearer [REDACTED]", text)
    return re.sub(r"(?i)(token|password|secret|authorization)\s*[:=]\s*\S+", r"\1=[REDACTED]", text)
