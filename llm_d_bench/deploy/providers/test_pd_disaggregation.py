"""Tests for the structured P/D disaggregation deployment adapter."""

import json

import pytest

from llm_d_bench.deploy.providers.pd_disaggregation import PdDisaggregationAdapter


class _ReadinessRunner:
    def __init__(self) -> None:
        self.commands: list[list[str]] = []

    async def __call__(self, command: list[str]) -> tuple[int, str, str]:
        self.commands.append(command)
        if command[1:3] == ["get", "service"]:
            return 0, json.dumps({
                "items": [{
                    "metadata": {"name": "pd-disaggregation-epp"},
                    "spec": {"ports": [
                        {"name": "grpc-ext-proc", "port": 9002},
                        {"name": "http-metrics", "port": 9090},
                        {"name": "http", "port": 80},
                    ]},
                }],
            }), ""
        return 0, "deployment successfully rolled out", ""


@pytest.mark.asyncio
async def test_readiness_discovers_epp_router_service():
    runner = _ReadinessRunner()
    adapter = PdDisaggregationAdapter.__new__(PdDisaggregationAdapter)
    adapter._runner = runner
    adapter._timeout = 30
    execution = {"namespace": "llm-d-bench-run"}

    result = await adapter.readiness(execution)

    assert result.accepted
    assert execution["endpoint_url"] == "http://pd-disaggregation-epp.llm-d-bench-run.svc:80"
    assert runner.commands[-1] == [
        "kubectl", "get", "service", "--namespace", "llm-d-bench-run", "--output", "json",
    ]