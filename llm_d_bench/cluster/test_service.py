"""Tests for cluster hardware capacity accounting."""

import json
from types import SimpleNamespace

import pytest

from llm_d_bench.cluster import service
from llm_d_bench.cluster.service import _active_gpu_allocations
from llm_d_bench.utils.shell import CommandResult


def _claim(*results: dict) -> dict:
    return {"status": {"allocation": {"devices": {"results": list(results)}}}}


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