"""Tests for the structured precise-prefix-cache-routing deployment adapter."""

import json
from pathlib import Path

import pytest
import yaml

from llm_d_bench.deploy.providers.precise_prefix_cache_routing import (
    PrecisePrefixCacheRoutingAdapter,
    UPSTREAM_SAMPLE_PEAK_PREFILL_THROUGHPUT,
)


def _valid_overrides(**extra):
    overrides = {
        "model": {"name": "Qwen/Qwen3-30B-A3B"},
        "runtime": {"image": "ghcr.io/llm-d/llm-d-xpu:v0.9.0"},
        "decode": {"replicaCount": 8, "tensorParallelSize": 4},
    }
    overrides.update(extra)
    return overrides


def test_parameters_requires_model_image_and_decode_topology():
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)

    with pytest.raises(ValueError, match="model.name"):
        adapter._parameters(_valid_overrides(model={}))
    with pytest.raises(ValueError, match="tagged runtime.image"):
        adapter._parameters(_valid_overrides(runtime={"image": "untagged"}))
    with pytest.raises(ValueError, match="replicaCount and tensorParallelSize"):
        adapter._parameters(_valid_overrides(decode={"replicaCount": 0, "tensorParallelSize": 4}))


def test_parameters_validates_optional_router_overrides():
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)

    with pytest.raises(ValueError, match="peakPrefillThroughput must be a positive number"):
        adapter._parameters(_valid_overrides(router={"peakPrefillThroughput": -1}))
    with pytest.raises(ValueError, match="valuesOverride must be a YAML string"):
        adapter._parameters(_valid_overrides(router={"valuesOverride": 123}))
    with pytest.raises(ValueError, match="mountPath must be an absolute host path"):
        adapter._parameters(_valid_overrides(runtime={"image": "img:tag", "mountPath": "relative/path"}))


def test_parameters_defaults_router_fields_to_none():
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)

    parameters = adapter._parameters(_valid_overrides())

    assert parameters["peak_prefill_throughput"] is None
    assert parameters["router_values_override"] is None
    assert parameters["max_model_len"] is None
    assert parameters["gpu_memory_utilization"] is None


def _upstream_deployment_documents():
    return [
        {
            "apiVersion": "apps/v1",
            "kind": "Deployment",
            "metadata": {"name": "precise-prefix-cache-routing-xpu-vllm-decode"},
            "spec": {
                "replicas": 2,
                "template": {
                    "spec": {
                        "containers": [{
                            "name": "modelserver",
                            "command": ["vllm", "serve"],
                            "args": [
                                "Qwen/Qwen3-0.6B", "--port=$(POD_PORT)", "--dtype=float16",
                                "--block-size=64",
                                '--kv-events-config={"topic":"kv@$(POD_IP):$(POD_PORT)@Qwen/Qwen3-0.6B"}',
                            ],
                            "env": [{"name": "DO_NOT_TRACK", "value": "1"}],
                        }],
                    },
                },
            },
        },
        {
            "apiVersion": "resource.k8s.io/v1",
            "kind": "ResourceClaimTemplate",
            "metadata": {"name": "precise-prefix-cache-routing-xpu-vllm-intel-claim-template-decode"},
            "spec": {"spec": {"devices": {"requests": [{"name": "intel", "exactly": {"deviceClassName": "gpu.intel.com", "count": 1}}]}}},
        },
    ]


def test_patch_modelserver_sets_model_replicas_tp_and_claim_count():
    documents = _upstream_deployment_documents()
    parameters = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)._parameters(
        _valid_overrides(decode={"replicaCount": 8, "tensorParallelSize": 4, "maxModelLen": 6000, "gpuMemoryUtilization": 0.9})
    )

    PrecisePrefixCacheRoutingAdapter._patch_modelserver(documents, parameters)

    deployment = next(item for item in documents if item["kind"] == "Deployment")
    container = deployment["spec"]["template"]["spec"]["containers"][0]
    assert deployment["spec"]["replicas"] == 8
    assert container["args"][0] == "Qwen/Qwen3-30B-A3B"
    assert "--tensor-parallel-size=4" in container["args"]
    assert "--max-model-len=6000" in container["args"]
    assert "--gpu-memory-utilization=0.9" in container["args"]
    kv_events_argument = next(item for item in container["args"] if item.startswith("--kv-events-config="))
    kv_events = yaml.safe_load(kv_events_argument.removeprefix("--kv-events-config="))
    assert kv_events["topic"] == "kv@$(POD_IP):$(POD_PORT)@Qwen/Qwen3-30B-A3B"
    assert container["image"] == "ghcr.io/llm-d/llm-d-xpu:v0.9.0"
    claim = next(item for item in documents if item["kind"] == "ResourceClaimTemplate")
    assert claim["spec"]["spec"]["devices"]["requests"][0]["exactly"]["count"] == 4


def test_patch_modelserver_applies_custom_parameters_and_mount_path():
    documents = _upstream_deployment_documents()
    parameters = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)._parameters(_valid_overrides(
        runtime={"image": "img:tag", "mountPath": "/mnt/data/huggingface-cache", "environment": {"HF_HOME": "/models"}},
        customParameters=[{"target": "decode", "kind": "argument", "name": "max-num-seqs", "value": "64"}],
    ))

    PrecisePrefixCacheRoutingAdapter._patch_modelserver(documents, parameters)

    deployment = next(item for item in documents if item["kind"] == "Deployment")
    container = deployment["spec"]["template"]["spec"]["containers"][0]
    assert container["args"][0] == "/model-cache"
    assert "--max-num-seqs=64" in container["args"]
    assert {"name": "HF_HOME", "value": "/models"} in container["env"]
    pod_spec = deployment["spec"]["template"]["spec"]
    assert {"name": "model-cache", "hostPath": {"path": "/mnt/data/huggingface-cache", "type": "DirectoryOrCreate"}} in pod_spec["volumes"]
    assert {"name": "model-cache", "mountPath": "/model-cache", "readOnly": True} in container["volumeMounts"]


def _write_router_values(path: Path, model_name: str = "Qwen/Qwen3-0.6B") -> None:
    plugins_config = {
        "apiVersion": "llm-d.ai/v1alpha1",
        "kind": "EndpointPickerConfig",
        "plugins": [
            {"type": "token-producer", "parameters": {"modelName": model_name, "vllm": {"url": "http://precise-prefix-cache-routing-render:8000"}}},
            {"type": "precise-prefix-cache-producer", "parameters": {"tokenProcessorConfig": {"blockSizeTokens": 64}}},
            {"type": "prefix-cache-affinity-filter", "parameters": {"peakPrefillThroughput": UPSTREAM_SAMPLE_PEAK_PREFILL_THROUGHPUT}},
        ],
    }
    base = {
        "router": {
            "epp": {
                "replicas": 1,
                "pluginsConfigFile": "precise-prefix-cache-routing-plugins.yaml",
                "pluginsCustomConfig": {
                    "precise-prefix-cache-routing-plugins.yaml": yaml.safe_dump(plugins_config, sort_keys=False),
                },
            },
        },
    }
    path.write_text(yaml.safe_dump(base, sort_keys=False), encoding="utf-8")


def test_patched_router_values_updates_model_name_and_peak_prefill_throughput(tmp_path: Path):
    router_values = tmp_path / "router.values.yaml"
    _write_router_values(router_values)
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    adapter._router_values = router_values

    patched = adapter._patched_router_values("Qwen/Qwen3-30B-A3B", 12345)

    base = yaml.safe_load(patched)
    plugins_config = yaml.safe_load(base["router"]["epp"]["pluginsCustomConfig"]["precise-prefix-cache-routing-plugins.yaml"])
    token_producer = next(item for item in plugins_config["plugins"] if item["type"] == "token-producer")
    affinity_filter = next(item for item in plugins_config["plugins"] if item["type"] == "prefix-cache-affinity-filter")
    assert token_producer["parameters"]["modelName"] == "Qwen/Qwen3-30B-A3B"
    assert affinity_filter["parameters"]["peakPrefillThroughput"] == 12345
    # Unrelated plugin config (block size, render URL) survives the round-trip untouched.
    producer = next(item for item in plugins_config["plugins"] if item["type"] == "precise-prefix-cache-producer")
    assert producer["parameters"]["tokenProcessorConfig"]["blockSizeTokens"] == 64
    assert token_producer["parameters"]["vllm"]["url"] == "http://precise-prefix-cache-routing-render:8000"


def test_patched_router_values_leaves_peak_prefill_throughput_when_not_overridden(tmp_path: Path):
    router_values = tmp_path / "router.values.yaml"
    _write_router_values(router_values)
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    adapter._router_values = router_values

    patched = adapter._patched_router_values("Qwen/Qwen3-32B", None)

    base = yaml.safe_load(patched)
    plugins_config = yaml.safe_load(base["router"]["epp"]["pluginsCustomConfig"]["precise-prefix-cache-routing-plugins.yaml"])
    affinity_filter = next(item for item in plugins_config["plugins"] if item["type"] == "prefix-cache-affinity-filter")
    assert affinity_filter["parameters"]["peakPrefillThroughput"] == UPSTREAM_SAMPLE_PEAK_PREFILL_THROUGHPUT


def test_extract_model_name_reads_first_arg_of_modelserver_container():
    manifest = yaml.safe_dump_all(_upstream_deployment_documents())

    model = PrecisePrefixCacheRoutingAdapter._extract_model_name(manifest)

    assert model == "Qwen/Qwen3-0.6B"


def test_extract_model_name_uses_kv_topic_when_model_is_mounted_path():
    documents = _upstream_deployment_documents()
    container = documents[0]["spec"]["template"]["spec"]["containers"][0]
    container["args"][0] = "/model-cache"

    model = PrecisePrefixCacheRoutingAdapter._extract_model_name(yaml.safe_dump_all(documents))

    assert model == "Qwen/Qwen3-0.6B"


def test_extract_model_name_returns_none_when_no_deployment_present():
    manifest = yaml.safe_dump({"apiVersion": "v1", "kind": "Service", "metadata": {"name": "foo"}})

    assert PrecisePrefixCacheRoutingAdapter._extract_model_name(manifest) is None


def test_extract_calibration_chunk_size_uses_vllm_max_num_batched_tokens():
    documents = _upstream_deployment_documents()
    documents[0]["spec"]["template"]["spec"]["containers"][0]["args"].append(
        "--max-num-batched-tokens=4096"
    )

    chunk_size = PrecisePrefixCacheRoutingAdapter._extract_calibration_chunk_size(
        yaml.safe_dump_all(documents)
    )

    assert chunk_size == 4096


def test_extract_calibration_chunk_size_defaults_to_upstream_recipe_value():
    assert PrecisePrefixCacheRoutingAdapter._extract_calibration_chunk_size(
        yaml.safe_dump_all(_upstream_deployment_documents())
    ) == 8192


def test_extract_calibration_chunk_size_leaves_one_token_below_max_model_len():
    documents = _upstream_deployment_documents()
    documents[0]["spec"]["template"]["spec"]["containers"][0]["args"].append(
        "--max-model-len=6000"
    )

    assert PrecisePrefixCacheRoutingAdapter._extract_calibration_chunk_size(
        yaml.safe_dump_all(documents)
    ) == 5999


def test_resolve_router_values_prefers_override_then_patched_then_derived_then_static(tmp_path: Path):
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    static_router_values = tmp_path / "static-router-values.yaml"
    _write_router_values(static_router_values)
    adapter._router_values = static_router_values

    directory = tmp_path / "artifact"
    directory.mkdir()
    manifest_path = directory / "manifest.yaml"
    manifest_path.write_text(yaml.safe_dump_all(_upstream_deployment_documents()), encoding="utf-8")

    class _Artifact:
        manifest_ref = str(manifest_path)

    # No override or patched file yet -> derives modelName from the manifest and writes it.
    resolved = adapter._resolve_router_values(_Artifact())
    assert resolved == directory / "router-values-patched.yaml"
    derived = yaml.safe_load(resolved.read_text(encoding="utf-8"))
    plugins_config = yaml.safe_load(derived["router"]["epp"]["pluginsCustomConfig"]["precise-prefix-cache-routing-plugins.yaml"])
    token_producer = next(item for item in plugins_config["plugins"] if item["type"] == "token-producer")
    assert token_producer["parameters"]["modelName"] == "Qwen/Qwen3-0.6B"

    # An override file, once present, always wins.
    (directory / "router-values-override.yaml").write_text("custom: true\n", encoding="utf-8")
    assert adapter._resolve_router_values(_Artifact()) == directory / "router-values-override.yaml"


class _ReadinessRunner:
    def __init__(self) -> None:
        self.commands: list[list[str]] = []

    async def __call__(self, command: list[str]) -> tuple[int, str, str]:
        self.commands.append(command)
        return 0, "deployment successfully rolled out", ""


@pytest.mark.asyncio
async def test_readiness_exposes_routed_and_baseline_endpoints():
    runner = _ReadinessRunner()
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    adapter._runner = runner
    adapter._timeout = 30
    async def calibrate(_namespace, _model, _chunk_size):
        return 12345

    async def apply_calibrated(execution, measured):
        execution["calibration_output"] = f"PEAK_PREFILL_THROUGHPUT={measured}"

    adapter._calibrate_peak_prefill_throughput = calibrate
    adapter._apply_calibrated_router_values = apply_calibrated
    execution = {
        "namespace": "llmd-precise-prefix-cache-routing-run",
        "model": "Qwen/Qwen3-30B-A3B",
        "calibration_chunk_size": 8192,
    }

    result = await adapter.readiness(execution)

    assert result.accepted
    assert execution["endpoint_url"] == "http://precise-prefix-cache-routing-epp.llmd-precise-prefix-cache-routing-run.svc:80"
    assert execution["baseline_endpoint_url"] == (
        "http://precise-prefix-cache-routing-baseline.llmd-precise-prefix-cache-routing-run.svc:8000"
    )
    assert execution["calibrated_peak_prefill_throughput"] == 12345
    assert runner.commands[-1] == [
        "kubectl", "rollout", "status", "deployment/precise-prefix-cache-routing-epp",
        "--namespace", "llmd-precise-prefix-cache-routing-run", "--timeout=30s",
    ]


@pytest.mark.asyncio
async def test_readiness_reuses_successful_calibration():
    runner = _ReadinessRunner()
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    adapter._runner = runner
    adapter._timeout = 30

    async def calibrate(_namespace, _model, _chunk_size):
        raise AssertionError("readiness must not repeat a successful calibration")

    async def apply_calibrated(_execution, _measured):
        raise AssertionError("readiness must not reapply calibrated router values")

    adapter._calibrate_peak_prefill_throughput = calibrate
    adapter._apply_calibrated_router_values = apply_calibrated
    execution = {
        "namespace": "llmd-precise-prefix-cache-routing-run",
        "model": "Qwen/Qwen3-30B-A3B",
        "calibration_chunk_size": 8192,
        "calibrated_peak_prefill_throughput": 12345,
    }

    result = await adapter.readiness(execution)

    assert result.accepted
    assert execution["calibrated_peak_prefill_throughput"] == 12345
    assert len(runner.commands) == 2


@pytest.mark.asyncio
async def test_readiness_fails_when_live_calibration_fails():
    runner = _ReadinessRunner()
    adapter = PrecisePrefixCacheRoutingAdapter.__new__(PrecisePrefixCacheRoutingAdapter)
    adapter._runner = runner
    adapter._timeout = 30

    async def calibrate(_namespace, _model, _chunk_size):
        raise RuntimeError("measurement failed")

    adapter._calibrate_peak_prefill_throughput = calibrate
    execution = {
        "namespace": "llmd-precise-prefix-cache-routing-run",
        "model": "Qwen/Qwen3-30B-A3B",
        "calibration_chunk_size": 8192,
    }

    result = await adapter.readiness(execution)

    assert not result.accepted
    assert result.reasons == ["peakPrefillThroughput calibration failed: measurement failed"]
    assert "endpoint_url" not in execution
