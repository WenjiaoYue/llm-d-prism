"""Tests for cluster hardware capacity accounting."""

import json
from types import SimpleNamespace

import pytest

from llm_d_bench.cluster import service
from llm_d_bench.cluster.service import _active_gpu_allocations
from llm_d_bench.utils.shell import CommandResult


def _claim(*results: dict) -> dict:
    return {"status": {"allocation": {"devices": {"results": list(results)}}}}


def test_node_summary_reports_scheduling_disabled_from_spec_unschedulable():
    cordoned = {
        "metadata": {"name": "worker-1", "labels": {}},
        "spec": {"unschedulable": True},
        "status": {"conditions": [{"type": "Ready", "status": "True"}]},
    }
    schedulable = {
        "metadata": {"name": "worker-2", "labels": {}},
        "spec": {},
        "status": {"conditions": [{"type": "Ready", "status": "True"}]},
    }

    assert service._node_summary(cordoned)["schedulingDisabled"] is True
    assert service._node_summary(schedulable)["schedulingDisabled"] is False


@pytest.mark.asyncio
async def test_set_node_maintenance_cordons_worker_but_rejects_control_plane(monkeypatch):
    nodes_payload = {
        "items": [
            {
                "metadata": {"name": "worker-1", "labels": {}},
                "spec": {"taints": []},
                "status": {"conditions": [{"type": "Ready", "status": "True"}]},
            },
            {
                "metadata": {"name": "cp-1", "labels": {"node-role.kubernetes.io/control-plane": ""}},
                "spec": {"taints": [{"key": "node-role.kubernetes.io/control-plane", "effect": "NoSchedule"}]},
                "status": {"conditions": [{"type": "Ready", "status": "True"}]},
            },
        ]
    }

    calls: list[list[str]] = []

    async def fake_kubectl(command, *_args, **_kwargs):
        if command[:2] == ["get", "nodes"]:
            return CommandResult(("kubectl",), 0, json.dumps(nodes_payload), "")
        calls.append(command)
        return CommandResult(("kubectl",), 0, "node/worker-1 cordoned", "")

    monkeypatch.setattr(service, "run_kubectl", fake_kubectl)

    results = await service.set_node_maintenance(
        SimpleNamespace(id="cluster"), ["worker-1", "cp-1", "missing-node"], disabled=True
    )

    by_name = {item["name"]: item for item in results}
    assert by_name["worker-1"]["ok"] is True
    assert by_name["worker-1"]["schedulingDisabled"] is True
    assert by_name["cp-1"]["ok"] is False
    assert "control-plane" in by_name["cp-1"]["error"]
    assert by_name["missing-node"]["ok"] is False
    assert calls == [["cordon", "worker-1"]]


def test_active_gpu_allocations_ignore_admin_access_monitoring_claims():
    claims = [
        _claim(
            {"driver": "gpu.intel.com", "device": "gpu-1", "adminAccess": True},
            {"driver": "gpu.intel.com", "device": "gpu-2", "adminAccess": True},
        ),
        _claim({"driver": "gpu.intel.com", "device": "gpu-3"}),
        _claim({"driver": "example.com", "device": "other-device"}),
    ]

    assert _active_gpu_allocations([], claims) == 1


def _slice(node: str, *devices: tuple[str, str]) -> dict:
    return {
        "spec": {
            "driver": "gpu.intel.com",
            "nodeName": node,
            "pool": {"name": node},
            "devices": [
                {"name": name, "attributes": {"pciAddress": {"string": pci}}}
                for name, pci in devices
            ],
        }
    }


def _memory_slice(node: str, *memory_values: str) -> dict:
    return {
        "spec": {
            "driver": "gpu.intel.com",
            "nodeName": node,
            "pool": {"name": node},
            "devices": [
                {"name": f"gpu-{index}", "capacity": {"memory": {"value": value}}}
                for index, value in enumerate(memory_values, start=1)
            ],
        }
    }


def test_hardware_summary_counts_only_unallocated_devices_in_configured_scope(monkeypatch):
    slices = [
        _slice("node-a", ("gpu-a1", "0000:01:00.0"), ("gpu-a2", "0000:02:00.0")),
        _slice("node-b", ("gpu-b1", "0000:01:00.0"), ("gpu-b2", "0000:02:00.0")),
    ]
    devices = service._resource_slice_gpu_devices(slices)
    claims = [
        _claim({"driver": "gpu.intel.com", "pool": "node-a", "device": "gpu-a1"}),
        _claim({"driver": "gpu.intel.com", "pool": "node-b", "device": "gpu-b2"}),
    ]
    nodes = [{"gpuCount": 2, "gpu": True}, {"gpuCount": 2, "gpu": True}]
    monkeypatch.setenv("PRISM_K8S_TARGET_NODE", "node-a")
    monkeypatch.setenv("PRISM_GPU_PCI_ALLOWLIST", "0000:01:00.0,0000:02:00.0")

    hardware = service._hardware_summary(
        nodes,
        allocated_gpu_count=2,
        gpu_devices=devices,
        allocated_gpu_devices=service._active_gpu_device_keys(claims),
    )

    assert hardware["gpuCount"] == 4
    assert hardware["availableGpuCount"] == 2
    assert hardware["configuredGpuLimit"] == 2
    assert hardware["usableGpuCount"] == 1


def test_hardware_summary_reports_usage_and_vram():
    nodes = [{"name": "node-a", "cpu": 16, "memoryBytes": 64 * 1024**3, "gpuCount": 4, "gpu": True}]
    hardware = service._hardware_summary(
        nodes,
        allocated_gpu_count=1,
        vram_bytes=192 * 1024**3,
        node_usage={"cpuMillicores": 4000, "memoryBytes": 16 * 1024**3},
    )

    assert hardware["cpuUsagePercent"] == 25
    assert hardware["memoryUsagePercent"] == 25
    assert hardware["gpuUsagePercent"] == 25
    assert hardware["vramBytes"] == 192 * 1024**3
    assert hardware["vramUsagePercent"] is None


def test_node_summary_with_gpus_validates_in_pydantic():
    from llm_d_bench.cluster.models import KubernetesSummary

    node = {
        "name": "worker-1",
        "version": "v1.28.0",
        "osImage": "Ubuntu 22.04",
        "ready": True,
        "cpu": 16.0,
        "cpuUsagePercent": 25.0,
        "memoryBytes": 64 * 1024**3,
        "memoryUsagePercent": 50.0,
        "gpu": True,
        "gpuCount": 2,
        "gpuUsagePercent": 80.0,
        "vramBytes": 96 * 1024**3,
        "vramUsagePercent": 40.0,
        "role": "worker",
        "gpus": [
            {
                "id": "gpu-0",
                "index": 0,
                "name": "GPU #0",
                "pciAddress": "0000:03:00.0",
                "computeUsagePercent": 80.0,
                "vramTotalBytes": 48 * 1024**3,
                "vramUsedBytes": 20 * 1024**3,
                "vramUsagePercent": 41.6,
                "vramReadThroughputBytes": 10000,
                "vramWriteThroughputBytes": 20000,
                "vramTotalThroughputBytes": 30000,
                "vramBandwidthPercent": 15.0,
            }
        ],
    }
    overview = {
        "components": {
            "intelDevicePlugin": {"installed": True, "ready": 1, "desired": 1, "status": "ready"},
            "monitoring": {"installed": True, "ready": 5, "desired": 5, "status": "ready"},
        },
        "nodes": [node],
        "namespaces": [],
        "hardware": {},
    }
    parsed = KubernetesSummary.model_validate(overview)
    assert len(parsed.nodes) == 1
    assert parsed.nodes[0].gpus[0].pci_address == "0000:03:00.0"
    assert parsed.nodes[0].gpus[0].vram_bandwidth_percent == 15.0


def test_hardware_summary_prefers_prometheus_gpu_and_vram_metrics():
    hardware = service._hardware_summary(
        [{"name": "node-a", "cpu": 16, "memoryBytes": 64 * 1024**3, "gpuCount": 4, "gpu": True}],
        allocated_gpu_count=1,
        vram_bytes=0,
        prometheus_metrics={
            "gpuUsagePercent": 72.34,
            "vramBytes": 96 * 1024**3,
            "vramUsagePercent": 55.55,
        },
    )

    assert hardware["gpuUsagePercent"] == 72.3
    assert hardware["vramBytes"] == 96 * 1024**3
    assert hardware["vramUsagePercent"] == 55.5


def test_hardware_summary_prefers_free_style_prometheus_memory_usage():
    hardware = service._hardware_summary(
        [{"name": "node-a", "cpu": 16, "memoryBytes": 64 * 1024**3, "gpuCount": 0, "gpu": False}],
        node_usage={"memoryBytes": 16 * 1024**3},
        prometheus_metrics={"memoryUsagePercent": 6.25},
    )

    assert hardware["memoryUsagePercent"] == 6.2


def test_hardware_summary_prefers_top_style_prometheus_cpu_usage():
    hardware = service._hardware_summary(
        [{"name": "node-a", "cpu": 16, "memoryBytes": 64 * 1024**3, "gpuCount": 0, "gpu": False}],
        node_usage={"cpuMillicores": 4000},
        prometheus_metrics={"cpuUsagePercent": 6.25},
    )

    assert hardware["cpuUsagePercent"] == 6.2


def test_resource_slice_gpu_vram_bytes():
    assert service._resource_slice_gpu_vram_bytes([_memory_slice("node-a", "48Gi", "512Mi")]) == int(48.5 * 1024**3)


def test_resource_slice_gpu_vram_bytes_counts_only_worker_nodes():
    slices = [_memory_slice("worker-a", "48Gi"), _memory_slice("control-plane", "48Gi")]

    assert service._resource_slice_gpu_vram_bytes(slices, {"worker-a"}) == 48 * 1024**3


def test_prometheus_device_values_filter_workers_and_dedupe_by_device():
    samples = [
        {"metric": {"node": "worker-a", "pci_bdf": "0000:01:00.0", "job": "xpumd-a"}, "value": [1, "51539607552"]},
        {"metric": {"node": "worker-a", "pci_bdf": "0000:01:00.0", "job": "xpumd-b"}, "value": [1, "51539607552"]},
        {"metric": {"node": "control-plane", "pci_bdf": "0000:02:00.0", "job": "xpumd"}, "value": [1, "51539607552"]},
    ]

    values = service._latest_device_values(samples, {"worker-a"}, {})

    assert values == {("worker-a", "0000:01:00.0"): 51539607552.0}


@pytest.mark.asyncio
async def test_prometheus_hardware_metrics_uses_compute_engine_utilization(monkeypatch):
    queries = []

    async def fake_local_port(cluster_id):
        assert cluster_id == "cluster-1"
        return 19090

    async def fake_query(_client, query):
        queries.append(query)
        if query == 'hw_gpu_utilization_ratio{hw_gpu_task="compute-all"}':
            return [
                {
                    "metric": {"node": "worker-a", "pci_bdf": "0000:01:00.0"},
                    "value": [1, "0.75"],
                }
            ]
        return []

    monkeypatch.setattr(service, "_prometheus_local_port", fake_local_port)
    monkeypatch.setattr(service, "_prometheus_query", fake_query)

    metrics = await service._prometheus_hardware_metrics(
        "cluster-1",
        {"worker-a"},
        {("worker-a", "gpu-a"): {"node": "worker-a", "pciAddress": "0000:01:00.0"}},
    )

    assert 'hw_gpu_utilization_ratio{hw_gpu_task="compute-all"}' in queries
    assert 'hw_gpu_utilization_ratio{hw_gpu_task="all"}' not in queries
    assert metrics["gpuUsagePercent"] == 75
    assert metrics["nodeGpu"] == {"worker-a": 75}


def test_instance_to_node_maps_prometheus_instance_label_via_node_uname_info():
    samples = [
        {"metric": {"instance": "172.19.0.2:9100", "nodename": "worker-a"}, "value": [1, "1"]},
        {"metric": {"instance": "172.19.0.3:9100", "node": "worker-b"}, "value": [1, "1"]},
        {"metric": {"instance": "172.19.0.4:9100"}, "value": [1, "1"]},
    ]

    mapping = service._instance_to_node(samples)

    assert mapping == {"172.19.0.2:9100": "worker-a", "172.19.0.3:9100": "worker-b"}


def test_latest_node_percent_values_falls_back_to_instance_mapping_and_filters_workers():
    samples = [
        {"metric": {"instance": "172.19.0.2:9100"}, "value": [1, "38.4"]},
        {"metric": {"instance": "172.19.0.9:9100"}, "value": [1, "99.9"]},
        {"metric": {"node": "worker-b"}, "value": [1, "150"]},
    ]
    instance_to_node = {"172.19.0.2:9100": "worker-a", "172.19.0.9:9100": "control-plane"}

    values = service._latest_node_percent_values(samples, instance_to_node, {"worker-a", "worker-b"})

    assert values == {"worker-a": 38.4, "worker-b": 100.0}


def test_annotate_node_usage_falls_back_to_prometheus_cpu_and_memory_when_metrics_api_missing():
    nodes = [{"name": "worker-a", "cpu": 8, "memoryBytes": 32 * 1024**3, "gpuCount": 0, "gpu": False}]

    annotated = service._annotate_node_usage(
        nodes,
        {},
        {"nodeCpu": {"worker-a": 38.4}, "nodeMemory": {"worker-a": 21.2}},
    )

    assert annotated[0]["cpuUsagePercent"] == 38.4
    assert annotated[0]["memoryUsagePercent"] == 21.2


def test_annotate_node_usage_prefers_free_style_prometheus_memory_usage():
    nodes = [{"name": "worker-a", "cpu": 8, "memoryBytes": 32 * 1024**3, "gpuCount": 0, "gpu": False}]

    annotated = service._annotate_node_usage(
        nodes,
        {"worker-a": {"memoryBytes": 8 * 1024**3}},
        {"nodeMemory": {"worker-a": 6.2}},
    )

    assert annotated[0]["memoryUsagePercent"] == 6.2


def test_annotate_node_usage_prefers_top_style_prometheus_cpu_usage():
    nodes = [{"name": "worker-a", "cpu": 8, "memoryBytes": 32 * 1024**3, "gpuCount": 0, "gpu": False}]

    annotated = service._annotate_node_usage(
        nodes,
        {"worker-a": {"cpuMillicores": 2000}},
        {"nodeCpu": {"worker-a": 6.2}},
    )

    assert annotated[0]["cpuUsagePercent"] == 6.2


def test_annotate_node_usage_adds_per_worker_utilization():
    nodes = [{"name": "worker-a", "cpu": 8, "memoryBytes": 32 * 1024**3, "gpuCount": 2, "gpu": True}]
    annotated = service._annotate_node_usage(
        nodes,
        {"worker-a": {"cpuMillicores": 2000, "memoryBytes": 8 * 1024**3}},
        {
            "nodeGpu": {"worker-a": 62.34},
            "nodeVram": {"worker-a": {"totalBytes": 48 * 1024**3, "usedBytes": 12 * 1024**3}},
        },
    )

    assert annotated[0]["cpuUsagePercent"] == 25
    assert annotated[0]["memoryUsagePercent"] == 25
    assert annotated[0]["gpuUsagePercent"] == 62.3
    assert annotated[0]["vramBytes"] == 48 * 1024**3
    assert annotated[0]["vramUsagePercent"] == 25


def test_hardware_summary_uses_node_with_pci_identity_not_pci_alone(monkeypatch):
    slices = [
        _slice("node-a", ("gpu-a1", "0000:01:00.0")),
        _slice("node-b", ("gpu-b1", "0000:01:00.0")),
    ]
    devices = service._resource_slice_gpu_devices(slices)
    monkeypatch.delenv("PRISM_K8S_TARGET_NODE", raising=False)
    monkeypatch.setenv("PRISM_GPU_PCI_ALLOWLIST", "0000:01:00.0")

    hardware = service._hardware_summary(
        [{"gpuCount": 1, "gpu": True}, {"gpuCount": 1, "gpu": True}],
        gpu_devices=devices,
        allocated_gpu_devices={("node-a", "gpu-a1")},
    )

    assert hardware["configuredGpuLimit"] == 2
    assert hardware["usableGpuCount"] == 1


@pytest.mark.asyncio
async def test_model_secret_discovery_returns_external_coordinates_without_values(monkeypatch):
    payload = {
        "items": [
            {
                "metadata": {"namespace": "models", "name": "huggingface", "creationTimestamp": "now"},
                "data": {"HF_TOKEN": "must-not-be-returned"},
            },
            {
                "metadata": {
                    "namespace": f"{service.cluster_settings.namespace_prefix}failed-deployment",
                    "name": "llm-d-hf-token",
                },
                "data": {"HF_TOKEN": "copied-deployment-token"},
            },
            {"metadata": {"namespace": "models", "name": "unrelated"}, "data": {"OTHER": "value"}},
        ]
    }

    async def fake_kubectl(*_args, **_kwargs):
        return CommandResult(("kubectl",), 0, json.dumps(payload), "")

    monkeypatch.setattr(service, "run_kubectl", fake_kubectl)
    result = await service.list_model_secrets(SimpleNamespace(id="cluster"))

    assert result == [{"namespace": "models", "name": "huggingface", "createdAt": "now"}]