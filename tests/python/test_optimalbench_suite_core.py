import asyncio
import os
from datetime import datetime
from pathlib import Path

from llm_d_bench.services.optimalbench_suite_core import OptimalBenchSuiteCore


def _core(events, scenario_results, deploy_result=True):
    async def deploy(context, config, values):
        events.append(("deploy", values))
        if deploy_result:
            config["_endpoint_url"] = "http://model"
        else:
            config["_deploy_error"] = "pods unavailable"
        return deploy_result

    async def run_scenario(**kwargs):
        events.append(("scenario", kwargs["scenario"]["name"], kwargs["warmup_seconds"]))
        outcome = scenario_results.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    async def teardown(context, config):
        events.append(("teardown", config["config_id"]))

    return OptimalBenchSuiteCore(
        generate_values=lambda context, config: "rendered-values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        now=lambda: datetime(2026, 8, 9, 12, 0, 0),
        root_exists=lambda root: root == Path("/benchmark-root"),
    )


def test_suite_core_preserves_deploy_scenarios_teardown_and_partial_result() -> None:
    events = []
    core = _core(events, [{"status": "completed", "metrics": {"throughput_rps": 2}}, RuntimeError("endpoint reset")])
    config = {"config_id": "pd-1", "type": "pd", "guide": "pd-disaggregation"}

    result = asyncio.run(core.run(
        config,
        [{"name": "warm", "suite_name": "smoke"}, {"name": "steady", "suite_name": "smoke"}],
        {"model_name": "qwen", "warmup_enabled": True, "warmup_seconds": 12},
        llmdbenchmark_root="/benchmark-root",
    ))

    assert result["status"] == "partial"
    assert [item["status"] for item in result["scenario_results"]] == ["completed", "failed"]
    assert events == [("deploy", "rendered-values"), ("scenario", "warm", 12), ("scenario", "steady", 0), ("teardown", "pd-1")]
    assert config["_values_content"] == "rendered-values"


def test_suite_core_cleans_up_failed_deploy_and_restores_llmdbenchmark_root(monkeypatch) -> None:
    events = []
    core = _core(events, [], deploy_result=False)
    monkeypatch.setenv("LLMDBENCH_ROOT", "before")

    result = asyncio.run(core.run(
        {"config_id": "bad", "type": "pd"}, [], {}, llmdbenchmark_root="/benchmark-root",
    ))

    assert result["status"] == "deploy_failed"
    assert result["error"] == "pods unavailable"
    assert events == [("deploy", "rendered-values"), ("teardown", "bad")]
    assert os.environ["LLMDBENCH_ROOT"] == "before"


def test_suite_core_cleans_up_when_deployment_has_no_endpoint() -> None:
    events = []

    async def deploy(context, config, values):
        events.append("deploy")
        return True

    async def run_scenario(**kwargs):
        raise AssertionError("a missing endpoint must not start a scenario")

    async def teardown(context, config):
        events.append("teardown")

    core = OptimalBenchSuiteCore(
        generate_values=lambda context, config: "values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        root_exists=lambda root: True,
    )

    result = asyncio.run(core.run({"config_id": "no-endpoint"}, [{"name": "smoke"}], {}))

    assert result["status"] == "deploy_failed"
    assert result["error"] == "No endpoint URL available"
    assert events == ["deploy", "teardown"]


def test_suite_core_returns_error_when_llmdbenchmark_root_is_unavailable() -> None:
    events = []
    core = _core(events, [])

    result = asyncio.run(core.run({"config_id": "missing"}, [], {}, llmdbenchmark_root="/missing"))

    assert result["status"] == "error"
    assert "LLMDBENCH_ROOT not found" in result["error"]
    assert events == [("teardown", "missing")]


def test_suite_core_reports_cleanup_failure_without_retrying_cleanup() -> None:
    calls = []

    async def deploy(context, config, values):
        config["_endpoint_url"] = "http://model"
        return True

    async def run_scenario(**kwargs):
        return {"status": "completed", "metrics": {"throughput_rps": 1.0}}

    async def teardown(context, config):
        calls.append(config["config_id"])
        raise RuntimeError("namespace deletion timed out")

    core = OptimalBenchSuiteCore(
        generate_values=lambda context, config: "values",
        deploy=deploy,
        run_scenario=run_scenario,
        teardown=teardown,
        root_exists=lambda root: True,
    )

    result = asyncio.run(core.run({"config_id": "cleanup-fails"}, [{"name": "smoke"}], {}))

    assert result["status"] == "error"
    assert result["error"] == "namespace deletion timed out"
    assert calls == ["cleanup-fails"]