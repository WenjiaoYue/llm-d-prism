import asyncio
import json
import os
from io import BytesIO
from pathlib import Path
from urllib.error import HTTPError

import pytest

import llm_d_bench.services.runtime_composition as runtime_composition
from llm_d_bench.services.runtime_composition import (
    HttpBenchmarkScenarioClient,
    LocalLlmdBenchmarkScenarioClient,
    RestrictedKubectlRunner,
    RuntimeConfigurationError,
    RuntimeEnvironment,
    _load_llmdbenchmark_metrics,
    _redact_output,
    _validate_benchmark_response,
    build_deployment_executor_from_environment,
    build_runtime_from_environment,
)


def _environment(tmp_path: Path) -> dict[str, str]:
    manifest_root = tmp_path / "manifests"
    manifest_root.mkdir()
    manifest = manifest_root / "guide.yaml"
    manifest.write_text("apiVersion: v1\nkind: ConfigMap\n")
    kubectl = tmp_path / "kubectl"
    kubectl.write_text("#!/bin/sh\nexit 0\n")
    kubectl.chmod(0o755)
    return {
        "LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED": "true",
        "LLM_D_BENCH_GUIDE_ID": "optimized-baseline",
        "LLM_D_BENCH_GUIDE_SOURCE_REF": "llm-d@abc",
        "LLM_D_BENCH_GUIDE_CONTENT_HASH": "guide-hash",
        "LLM_D_BENCH_GUIDE_MANIFEST_PATH": str(manifest),
        "LLM_D_BENCH_GUIDE_READINESS_DEPLOYMENT_NAME": "model",
        "LLM_D_BENCH_GUIDE_MANIFEST_ROOT": str(manifest_root),
        "LLM_D_BENCH_KUBECTL_PATH": str(kubectl),
        "LLM_D_BENCH_NAMESPACE_PREFIX": "llm-d-bench-",
        "LLM_D_BENCH_BENCHMARK_ENDPOINT_URL": "https://benchmark.internal/run",
    }


def test_runtime_is_not_composed_without_explicit_enablement() -> None:
    assert build_runtime_from_environment({}) is None


def test_runtime_disables_namespace_retention_on_failure(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    environment["LLM_D_BENCH_E2E_RETAIN_NAMESPACE_ON_FAILURE"] = "true"

    assert RuntimeEnvironment.from_environment(environment).retain_namespace_on_failure is False


def test_runtime_environment_composes_only_complete_registered_ports(tmp_path: Path) -> None:
    runtime, catalog = build_runtime_from_environment(_environment(tmp_path))

    assert runtime is not None
    assert [definition.guide_id for definition in catalog.list_definitions()] == ["optimized-baseline"]


def test_deploy_module_runtime_flag_selects_only_the_new_evaluate_executor(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    _runtime, catalog = build_runtime_from_environment(environment)

    assert build_deployment_executor_from_environment(catalog, environment) is None

    environment["LLM_D_BENCH_DEPLOY_MODULE_RUNTIME"] = "true"
    executor = build_deployment_executor_from_environment(catalog, environment)

    assert executor is not None


def test_xpu_guide_runner_timeout_covers_its_readiness_window(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    manifest_root = Path(environment["LLM_D_BENCH_GUIDE_MANIFEST_ROOT"])
    guide_root = manifest_root / "llm-d"
    overlay = guide_root / "guides" / "optimized-baseline" / "modelserver" / "xpu" / "vllm"
    overlay.mkdir(parents=True)
    router_values = guide_root / "guides" / "optimized-baseline" / "router" / "values.yaml"
    router_values.parent.mkdir(parents=True)
    router_values.write_text("router: {}\n", encoding="ascii")
    direct_service = manifest_root / "direct-service.yaml"
    direct_service.write_text("apiVersion: v1\nkind: Service\n", encoding="ascii")
    harness_model_pvc = manifest_root / "harness-model-pvc.yaml"
    harness_model_pvc.write_text("apiVersion: v1\nkind: PersistentVolumeClaim\n", encoding="ascii")
    helm = tmp_path / "helm"
    helm.write_text("#!/bin/sh\nexit 0\n", encoding="ascii")
    helm.chmod(0o755)
    registry = tmp_path / "guides.json"
    registry.write_text(
        json.dumps(
            [
                {
                    "guide_id": "optimized-baseline-xpu",
                    "source_ref": "llm-d@abc",
                    "content_hash": "guide-hash",
                    "adapter_type": "optimized-baseline-xpu",
                    "manifest_path": str(overlay),
                    "guide_root": str(guide_root),
                    "router_values_path": str(router_values),
                    "direct_service_path": str(direct_service),
                        "harness_model_pvc_path": str(harness_model_pvc),
                    "router_chart": "oci://registry.example/router",
                    "router_chart_version": "v1",
                    "router_release_name": "router",
                    "model_id": "model",
                    "readiness_deployment_name": "model",
                    "endpoint_service_name": "direct-model",
                }
            ]
        ),
        encoding="ascii",
    )
    environment.update(
        {
            "LLM_D_BENCH_GUIDE_REGISTRY_FILE": str(registry),
            "LLM_D_BENCH_HELM_PATH": str(helm),
            "LLM_D_BENCH_KUBECTL_TIMEOUT_SECONDS": "30",
            "LLM_D_BENCH_READINESS_TIMEOUT_SECONDS": "900",
        }
    )

    _runtime, catalog = build_runtime_from_environment(environment)

    assert catalog.get_adapter("optimized-baseline-xpu")._command_runner._timeout_seconds == 900


def test_enabled_runtime_rejects_manifest_outside_approved_root(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    outside_manifest = tmp_path / "outside.yaml"
    outside_manifest.write_text("apiVersion: v1\n")
    environment["LLM_D_BENCH_GUIDE_MANIFEST_PATH"] = str(outside_manifest)

    with pytest.raises(RuntimeConfigurationError, match="inside"):
        build_runtime_from_environment(environment)


def test_runtime_composes_only_registered_multi_guide_catalog(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    manifest_root = Path(environment["LLM_D_BENCH_GUIDE_MANIFEST_ROOT"])
    second_manifest = manifest_root / "guide-b.yaml"
    second_manifest.write_text("apiVersion: v1\nkind: ConfigMap\n", encoding="ascii")
    registry = tmp_path / "guides.json"
    registry.write_text(
        json.dumps(
            [
                {
                    "guide_id": "guide-a",
                    "source_ref": "llm-d@a",
                    "content_hash": "hash-a",
                    "manifest_path": environment["LLM_D_BENCH_GUIDE_MANIFEST_PATH"],
                    "readiness_deployment_name": "model-a",
                    "endpoint_service_name": "model-a",
                    "endpoint_service_port": 8000,
                },
                {
                    "guide_id": "guide-b",
                    "source_ref": "llm-d@b",
                    "content_hash": "hash-b",
                    "manifest_path": str(second_manifest),
                    "readiness_deployment_name": "model-b",
                    "endpoint_service_name": "model-b",
                    "endpoint_service_port": 8001,
                },
            ]
        ),
        encoding="ascii",
    )
    environment["LLM_D_BENCH_GUIDE_REGISTRY_FILE"] = str(registry)

    _runtime, catalog = build_runtime_from_environment(environment)

    definitions = catalog.list_definitions()
    assert [definition.guide_id for definition in definitions] == ["guide-a", "guide-b"]
    assert definitions[1].capabilities["endpoint_service_port"] == 8001


def test_runtime_rejects_registry_duplicate_guides_and_missing_readiness_target(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    registry = tmp_path / "guides.json"
    entry = {
        "guide_id": "guide-a",
        "source_ref": "llm-d@a",
        "content_hash": "hash-a",
        "manifest_path": environment["LLM_D_BENCH_GUIDE_MANIFEST_PATH"],
        "readiness_deployment_name": "model-a",
    }
    registry.write_text(json.dumps([entry, entry]), encoding="ascii")
    environment["LLM_D_BENCH_GUIDE_REGISTRY_FILE"] = str(registry)
    with pytest.raises(RuntimeConfigurationError, match="duplicate"):
        build_runtime_from_environment(environment)

    missing_readiness_target = {key: value for key, value in entry.items() if key != "readiness_deployment_name"}
    registry.write_text(json.dumps([missing_readiness_target]), encoding="ascii")
    with pytest.raises(RuntimeConfigurationError, match="readiness_deployment_name"):
        build_runtime_from_environment(environment)


def test_kubectl_runner_rejects_unapproved_operation_and_namespace(tmp_path: Path) -> None:
    runner = RestrictedKubectlRunner(tmp_path / "kubectl", "llm-d-bench-")

    with pytest.raises(RuntimeConfigurationError, match="namespace"):
        runner._validate(["kubectl", "delete", "namespace", "default"])
    runner._validate(["kubectl", "create", "namespace", "llm-d-bench-run-1"])
    runner._validate(["kubectl", "delete", "namespace", "llm-d-bench-run-1"])
    runner._validate(["kubectl", "delete", "namespace", "llm-d-bench-run-1", "--wait=false"])
    runner._validate(["kubectl", "get", "pods", "--namespace", "llm-d-bench-run-1", "-o", "wide"])
    with pytest.raises(RuntimeConfigurationError, match="operation"):
        runner._validate(["kubectl", "get", "pods", "--namespace", "llm-d-bench-run-1"])


def test_kubectl_output_redacts_common_secret_forms() -> None:
    output = _redact_output(b"token=abc password: xyz Authorization: Bearer opaque-secret")

    assert "abc" not in output
    assert "xyz" not in output
    assert "opaque-secret" not in output
    assert "[REDACTED]" in output


def test_kubectl_runner_records_only_hashed_command_evidence(tmp_path: Path) -> None:
    kubectl = tmp_path / "kubectl"
    kubectl.write_text("#!/bin/sh\nprintf 'token=secret-value'\n", encoding="ascii")
    kubectl.chmod(0o755)
    runner = RestrictedKubectlRunner(kubectl, "llm-d-bench-")

    status, stdout, _stderr = asyncio.run(
        runner(["kubectl", "apply", "--namespace", "llm-d-bench-run-1", "--filename", "guide.yaml"])
    )

    assert status == 0
    assert "secret-value" not in stdout
    refs = runner.take_evidence_refs()
    assert len(refs) == 1
    assert refs[0].startswith("command-evidence://")
    assert "secret-value" not in refs[0]
    assert runner.take_evidence_refs() == []


def test_benchmark_response_requires_metrics_and_string_references() -> None:
    assert _validate_benchmark_response({"metrics": {"throughput_rps": 9.0}, "artifact_refs": ["object://raw"]})[
        "metrics"
    ] == {"throughput_rps": 9.0}

    with pytest.raises(RuntimeError, match="metrics object"):
        _validate_benchmark_response({"metrics": []})
    with pytest.raises(RuntimeError, match="list of strings"):
        _validate_benchmark_response({"metrics": {}, "evidence_refs": [1]})


def test_runtime_environment_accepts_only_readable_mounted_benchmark_authorization(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    authorization = tmp_path / "benchmark-authorization"
    authorization.write_text("Bearer mounted-secret\n", encoding="ascii")
    environment["LLM_D_BENCH_BENCHMARK_AUTHORIZATION_FILE"] = str(authorization)

    _runtime, _catalog = build_runtime_from_environment(environment)

    environment["LLM_D_BENCH_BENCHMARK_AUTHORIZATION_FILE"] = str(tmp_path / "missing")
    with pytest.raises(RuntimeConfigurationError, match="readable"):
        build_runtime_from_environment(environment)


def test_runtime_environment_accepts_a_pinned_local_llmdbenchmark_checkout(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    checkout = tmp_path / "llm-d-benchmark"
    executable = checkout / ".venv" / "bin" / "llmdbenchmark"
    executable.parent.mkdir(parents=True)
    executable.write_text("#!/bin/sh\nexit 0\n", encoding="ascii")
    executable.chmod(0o755)
    package = checkout / "llmdbenchmark" / "__init__.py"
    package.parent.mkdir()
    package.write_text('__version__ = "0.7.0"\n', encoding="ascii")
    spec = checkout / "config" / "specification" / "guides" / "optimized-baseline.yaml.j2"
    spec.parent.mkdir(parents=True)
    spec.write_text("base_dir: .\n", encoding="ascii")
    environment.pop("LLM_D_BENCH_BENCHMARK_ENDPOINT_URL")
    environment.update(
        {
            "LLM_D_BENCH_LLMD_BENCHMARK_ROOT": str(checkout),
            "LLM_D_BENCH_LLMD_BENCHMARK_VERSION": "0.7.0",
        }
    )

    settings = RuntimeEnvironment.from_environment(environment)

    assert settings is not None
    assert settings.llmdbenchmark_root == checkout.resolve()
    assert settings.benchmark_endpoint_url is None


def test_local_llmdbenchmark_mode_rejects_version_drift_and_http_transport(tmp_path: Path) -> None:
    environment = _environment(tmp_path)
    checkout = tmp_path / "llm-d-benchmark"
    executable = checkout / ".venv" / "bin" / "llmdbenchmark"
    executable.parent.mkdir(parents=True)
    executable.write_text("#!/bin/sh\nexit 0\n", encoding="ascii")
    executable.chmod(0o755)
    package = checkout / "llmdbenchmark" / "__init__.py"
    package.parent.mkdir()
    package.write_text('__version__ = "0.6.0"\n', encoding="ascii")
    spec = checkout / "config" / "specification" / "guides" / "optimized-baseline.yaml.j2"
    spec.parent.mkdir(parents=True)
    spec.write_text("base_dir: .\n", encoding="ascii")
    environment.update(
        {
            "LLM_D_BENCH_LLMD_BENCHMARK_ROOT": str(checkout),
            "LLM_D_BENCH_LLMD_BENCHMARK_VERSION": "0.7.0",
        }
    )

    with pytest.raises(RuntimeConfigurationError, match="version"):
        RuntimeEnvironment.from_environment(environment)

    package.write_text('__version__ = "0.7.0"\n', encoding="ascii")
    with pytest.raises(RuntimeConfigurationError, match="cannot configure a benchmark endpoint"):
        RuntimeEnvironment.from_environment(environment)


def test_benchmark_client_sends_the_deployed_endpoint_to_its_transport() -> None:
    client = HttpBenchmarkScenarioClient("https://benchmark.internal/run", 10)
    captured = {}
    client._post = lambda payload: captured.setdefault("payload", payload) or {"metrics": {}}  # type: ignore[method-assign]

    asyncio.run(
        client.run(
            endpoint_url="http://model.llm-d-bench-run-1.svc:8000",
            model_name="qwen",
            scenario={"name": "interactive"},
            task_context={},
            warmup_seconds=10,
            benchmark_tool="llmdbenchmark",
            llmdbenchmark_root=None,
            llmdbenchmark_spec=None,
        )
    )

    assert captured["payload"]["endpoint_url"] == "http://model.llm-d-bench-run-1.svc:8000"


def test_local_llmdbenchmark_client_uses_a_fixed_run_only_command(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "llm-d-benchmark"
    executable = root / ".venv" / "bin" / "llmdbenchmark"
    executable.parent.mkdir(parents=True)
    executable.write_text("#!/bin/sh\nexit 0\n", encoding="ascii")
    executable.chmod(0o755)
    captured: dict[str, object] = {}

    class Process:
        returncode = 0

        async def communicate(self) -> tuple[bytes, bytes]:
            return b"completed", b""

        def kill(self) -> None:
            raise AssertionError("successful command must not be killed")

    async def create_process(*command: str, **kwargs: object) -> Process:
        captured["command"] = command
        captured["kwargs"] = kwargs
        return Process()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", create_process)
    client = LocalLlmdBenchmarkScenarioClient(root, "0.7.0", 30)
    profile = root / "workload" / "profiles" / "inference-perf" / "sanity_random.yaml.in"
    profile.parent.mkdir(parents=True)
    profile.write_text("load: {}\n", encoding="ascii")
    summary = (
        root
        / ".sandbox-evaluate-results"
        / "llm-d-bench-run-1"
        / "run-1"
        / "results"
        / "experiment-1"
        / "summary_lifecycle_metrics.json"
    )
    summary.parent.mkdir(parents=True)
    summary.write_text(
        json.dumps(
            {
                "successes": {
                    "throughput": {
                        "requests_per_sec": 1.0,
                        "input_tokens_per_sec": 2.0,
                        "output_tokens_per_sec": 3.0,
                        "total_tokens_per_sec": 5.0,
                    },
                    "latency": {
                        metric: {"median": 0.1, "p90": 0.2, "p95": 0.3}
                        for metric in (
                            "request_latency",
                            "time_to_first_token",
                            "time_per_output_token",
                            "inter_token_latency",
                        )
                    },
                }
            }
        ),
        encoding="ascii",
    )

    result = asyncio.run(
        client.run(
            endpoint_url="http://direct-model.llm-d-bench-run-1.svc:8000",
            model_name="Qwen/Qwen3-0.6B",
            benchmark_namespace="llm-d-bench-run-1",
            scenario={"profile_file": "sanity_random.yaml"},
        )
    )

    assert captured["command"] == (
        str(executable),
        "--spec",
        "guides/optimized-baseline",
        "run",
        "--namespace",
        "llm-d-bench-run-1",
        "--workspace",
        str(root / ".sandbox-evaluate-results" / "llm-d-bench-run-1"),
        "--endpoint-url",
        "http://direct-model.llm-d-bench-run-1.svc:8000",
        "--model",
        "Qwen/Qwen3-0.6B",
        "--harness",
        "inference-perf",
        "--workload",
        "sanity_random.yaml",
        "--wait-timeout",
        "30",
        "--envvarspod",
        "HTTP_PROXY,HTTPS_PROXY,http_proxy,https_proxy,NO_PROXY,no_proxy",
    )
    assert captured["kwargs"]["cwd"] == str(root)
    assert captured["kwargs"]["stdout"] == -1
    assert captured["kwargs"]["stderr"] == -1
    assert captured["kwargs"]["env"] == os.environ.copy()
    assert result["measurement_kind"] == "llmdbenchmark_harness"
    assert result["metrics"]["throughput_rps"] == 1.0


def test_load_llmdbenchmark_metrics_normalizes_lifecycle_summary(tmp_path: Path) -> None:
    summary_path = tmp_path / "run-1" / "results" / "experiment-1" / "summary_lifecycle_metrics.json"
    summary_path.parent.mkdir(parents=True)
    summary_path.write_text(
        json.dumps(
            {
                "successes": {
                    "throughput": {
                        "requests_per_sec": 1.25,
                        "input_tokens_per_sec": 400.0,
                        "output_tokens_per_sec": 50.0,
                        "total_tokens_per_sec": 450.0,
                    },
                    "latency": {
                        metric: {"median": 0.1, "p90": 0.2, "p95": 0.3}
                        for metric in (
                            "request_latency",
                            "time_to_first_token",
                            "time_per_output_token",
                            "inter_token_latency",
                        )
                    },
                }
            }
        ),
        encoding="ascii",
    )

    metrics, parsed_path = _load_llmdbenchmark_metrics(tmp_path)

    assert parsed_path == summary_path
    assert metrics == {
        "throughput_rps": 1.25,
        "input_throughput_tps": 400.0,
        "output_throughput_tps": 50.0,
        "total_throughput_tps": 450.0,
        "request_latency_p50_ms": 100.0,
        "request_latency_p90_ms": 200.0,
        "request_latency_p95_ms": 300.0,
        "ttft_p50_ms": 100.0,
        "ttft_p90_ms": 200.0,
        "ttft_p95_ms": 300.0,
        "tpot_p50_ms": 100.0,
        "tpot_p90_ms": 200.0,
        "tpot_p95_ms": 300.0,
        "itl_p50_ms": 100.0,
        "itl_p90_ms": 200.0,
        "itl_p95_ms": 300.0,
    }


def test_benchmark_client_preserves_non_secret_http_failure_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    client = HttpBenchmarkScenarioClient("https://benchmark.internal/run", 10)
    response = BytesIO(b'{"error":"guide probe failed"}')
    monkeypatch.setattr(
        runtime_composition,
        "urlopen",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            HTTPError("https://benchmark.internal/run", 502, "Bad Gateway", None, response)
        ),
    )

    with pytest.raises(RuntimeError, match="HTTP 502: .*guide probe failed"):
        client._post(
            {
                "endpoint_url": "http://model.llm-d-bench-run-1.svc:8000",
                "model_name": "qwen",
                "scenario": {},
                "warmup_seconds": 0,
                "benchmark_tool": "llmdbenchmark",
            }
        )


def test_benchmark_client_accepts_a_non_empty_measurement_kind(monkeypatch: pytest.MonkeyPatch) -> None:
    client = HttpBenchmarkScenarioClient("https://benchmark.internal/run", 10)

    class Response:
        def read(self) -> bytes:
            return b'{"metrics":{},"measurement_kind":"deterministic_test_model"}'

        def __enter__(self):
            return self

        def __exit__(self, *_args) -> None:
            return None

    monkeypatch.setattr(runtime_composition, "urlopen", lambda *_args, **_kwargs: Response())

    result = client._post(
        {
            "endpoint_url": "http://model.llm-d-bench-run-1.svc:8000",
            "model_name": "qwen",
            "scenario": {},
            "warmup_seconds": 0,
            "benchmark_tool": "llmdbenchmark",
        }
    )

    assert result["measurement_kind"] == "deterministic_test_model"
