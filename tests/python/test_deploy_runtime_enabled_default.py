from pathlib import Path

from llm_d_bench.deploy.runtime.composition import RuntimeEnvironment


def test_runtime_is_enabled_when_the_flag_is_not_set(tmp_path: Path) -> None:
    kubectl = tmp_path / "kubectl"
    kubectl.write_text("#!/bin/sh\n", encoding="ascii")
    kubectl.chmod(0o755)

    settings = RuntimeEnvironment.from_environment(
        {
            "LLM_D_BENCH_GUIDE_MANIFEST_ROOT": str(tmp_path),
            "LLM_D_BENCH_KUBECTL_PATH": str(kubectl),
            "LLM_D_BENCH_NAMESPACE_PREFIX": "llm-d-bench-",
        }
    )

    assert settings is not None


def test_runtime_can_be_explicitly_disabled() -> None:
    assert RuntimeEnvironment.from_environment({"LLM_D_BENCH_DEPLOY_RUNTIME_ENABLED": "false"}) is None


def test_runtime_allows_only_configured_model_environment_values(tmp_path: Path) -> None:
    kubectl = tmp_path / "kubectl"
    kubectl.write_text("#!/bin/sh\n", encoding="ascii")
    kubectl.chmod(0o755)

    settings = RuntimeEnvironment.from_environment(
        {
            "LLM_D_BENCH_GUIDE_MANIFEST_ROOT": str(tmp_path),
            "LLM_D_BENCH_KUBECTL_PATH": str(kubectl),
            "LLM_D_BENCH_NAMESPACE_PREFIX": "llm-d-bench-",
            "HTTP_PROXY": "http://proxy.ims.intel.com:911",
            "HTTPS_PROXY": "http://proxy.ims.intel.com:911",
            "HF_ENDPOINT": "https://hf-mirror.com",
            "UNRELATED_SECRET": "must-not-be-injected",
        }
    )

    assert settings is not None
    assert settings.model_environment == {
        "HTTP_PROXY": "http://proxy.ims.intel.com:911",
        "HTTPS_PROXY": "http://proxy.ims.intel.com:911",
        "HF_ENDPOINT": "https://hf-mirror.com",
    }


def test_runtime_can_retain_failed_namespaces(tmp_path: Path) -> None:
    kubectl = tmp_path / "kubectl"
    kubectl.write_text("#!/bin/sh\n", encoding="ascii")
    kubectl.chmod(0o755)

    settings = RuntimeEnvironment.from_environment(
        {
            "LLM_D_BENCH_GUIDE_MANIFEST_ROOT": str(tmp_path),
            "LLM_D_BENCH_KUBECTL_PATH": str(kubectl),
            "LLM_D_BENCH_NAMESPACE_PREFIX": "llm-d-bench-",
            "LLM_D_BENCH_RETAIN_NAMESPACE_ON_FAILURE": "true",
        }
    )

    assert settings is not None
    assert settings.retain_namespace_on_failure