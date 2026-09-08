from pathlib import Path

import yaml

from llm_d_bench.deploy.providers.guide_adapter import GuideDefinition
from llm_d_bench.deploy.providers.optimized_baseline import (
    OptimizedBaselineGuideAdapter,
    OptimizedBaselineGuidePolicy,
)


async def _runner(_command):
    return 0, "", ""


def _adapter(tmp_path: Path) -> tuple[OptimizedBaselineGuideAdapter, Path]:
    root = tmp_path / "guide"
    overlay = root / "rendered"
    overlay.mkdir(parents=True)
    full = root / "optimized.values.yaml"
    plugin_document = {
        "apiVersion": "llm-d.ai/v1alpha1",
        "kind": "EndpointPickerConfig",
        "plugins": [
            {"type": "approx-prefix-cache-producer"},
            {"type": "inflight-load-producer"},
            {"type": "prefix-cache-affinity-filter", "parameters": {"peakPrefillThroughput": 100}},
            {"type": "token-load-scorer"},
        ],
        "schedulingProfiles": [{"name": "default", "plugins": [
            {"pluginRef": "prefix-cache-affinity-filter"}, {"pluginRef": "token-load-scorer"},
        ]}],
    }
    full.write_text(yaml.safe_dump({"router": {"epp": {
        "pluginsConfigFile": "full.yaml",
        "pluginsCustomConfig": {"full.yaml": yaml.safe_dump(plugin_document)},
    }}}), encoding="utf-8")
    neutral = root / "neutral.values.yaml"
    neutral.write_text("router: {}\n", encoding="utf-8")
    policy = OptimizedBaselineGuidePolicy(
        namespace_prefix="test", guide_root=root, overlay_path=overlay,
        router_base_values_path=full, router_values_path=full,
        neutral_router_values_path=neutral, router_chart="chart", router_chart_version="1",
        router_release_name="router", model_deployment_name="model",
        endpoint_service_name="epp", endpoint_service_port=80,
        baseline_service_name="modelserver", baseline_service_port=8000,
        rendered_overlay_root=root,
    )
    return OptimizedBaselineGuideAdapter(
        GuideDefinition("optimized-baseline", "source", "hash", "supported"), _runner, policy=policy,
    ), overlay


def _plugin_types(values_path: Path) -> tuple[set[str], list[str]]:
    values = yaml.safe_load(values_path.read_text(encoding="utf-8"))
    epp = values["router"]["epp"]
    document = yaml.safe_load(epp["pluginsCustomConfig"][epp["pluginsConfigFile"]])
    return {item["type"] for item in document["plugins"]}, [item["pluginRef"] for item in document["schedulingProfiles"][0]["plugins"]]


def test_load_only_profile_keeps_load_producer_and_scorer(tmp_path):
    adapter, overlay = _adapter(tmp_path)
    types, scheduled = _plugin_types(adapter._router_values_for_profile("load-only", overlay))
    assert types == {"inflight-load-producer", "token-load-scorer"}
    assert scheduled == ["token-load-scorer"]


def test_affinity_only_profile_keeps_affinity_gate_without_final_scorer(tmp_path):
    adapter, overlay = _adapter(tmp_path)
    types, scheduled = _plugin_types(adapter._router_values_for_profile("affinity-only", overlay))
    assert types == {"approx-prefix-cache-producer", "inflight-load-producer", "prefix-cache-affinity-filter"}
    assert scheduled == ["prefix-cache-affinity-filter"]
