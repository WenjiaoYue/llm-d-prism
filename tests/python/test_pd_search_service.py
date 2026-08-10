import asyncio
from pathlib import Path
import subprocess

from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.api.models.pd_search import PDSearchRequest
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.aic_provider import CandidateBatch
from llm_d_bench.services.aic_cli_provider import AIConfiguratorCLIProvider
from llm_d_bench.services.pd_search_service import PDSearchService


class FakeAICProvider:
    async def generate(self, request):
        return CandidateBatch(
            candidates=[
                {"prefill_tp": 1, "prefill_replicas": 1, "decode_tp": 1, "decode_replicas": 1},
                {"p_tp": 1, "p_replicas": 1, "d_tp": 1, "d_replicas": 1},
                {"prefill_tp": 4, "prefill_replicas": 1, "decode_tp": 2, "decode_replicas": 1},
                {"prefill_tp": 0, "decode_tp": 1, "decode_replicas": 1},
            ],
            provider_name="fake-aic",
            provider_version="2026.08",
            source_payload={"request_model": request["model_name"]},
        )


def test_pd_search_service_deduplicates_and_filters_over_budget_candidates() -> None:
    batch = asyncio.run(PDSearchService(FakeAICProvider()).generate_candidates(
        PDSearchRequest(model_name="qwen", total_gpus=2),
    ))

    assert batch.provider_name == "fake-aic"
    assert batch.provider_version == "2026.08"
    assert batch.candidates == [{
        "type": "pd", "guide": "pd-disaggregation",
        "prefill_tp": 1, "prefill_replicas": 1,
        "decode_tp": 1, "decode_replicas": 1,
        "prefill_gpus": 1, "decode_gpus": 1, "total_gpus_used": 2,
        "config_id": "aic-p1x1-d1x1", "source": "aiconfigurator_seed",
    }]
    assert batch.source_payload["provider"] == "fake-aic"
    assert batch.source_payload["source_payload_hash"]


def test_pd_route_freezes_candidate_batch_in_search_run(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    client = TestClient(create_app(store, pd_search_service=PDSearchService(FakeAICProvider())))

    response = client.post("/api/v1/pd-search/tasks", json={"model_name": "qwen", "total_gpus": 2})

    assert response.status_code == 200
    assert response.json()["candidate_count"] == 1
    assert response.json()["candidate_provider"] == "fake-aic"
    run = store.get_run(response.json()["run_id"])
    assert run is not None
    candidate_batch = run.input_spec["raw"]["candidate_batch"]
    assert candidate_batch["provider"] == "fake-aic"
    assert candidate_batch["provider_version"] == "2026.08"
    assert candidate_batch["candidates"][0]["config_id"] == "aic-p1x1-d1x1"
    assert candidate_batch["source_payload_hash"]


def test_aic_cli_provider_builds_structured_command_and_parses_pd_csv(tmp_path: Path) -> None:
    seen = {}

    def runner(command, **kwargs):
        seen["command"] = command
        seen["timeout"] = kwargs["timeout"]
        input_path = Path(command[command.index("--yaml-path") + 1])
        payload = __import__("json").loads(input_path.read_text(encoding="ascii"))
        seen["experiment"] = payload["pd_search_auto_aic"]
        output_dir = Path(command[-1])
        (output_dir / "result").mkdir()
        (output_dir / "result" / "best_config_topn.csv").write_text(
            "(p)tp,(p)workers,(d)tp,(d)workers\n2,1,1,2\n", encoding="ascii",
        )
        return subprocess.CompletedProcess(command, 0, "ok", "")

    provider = AIConfiguratorCLIProvider("aic", runner=runner, version="test-v1")
    batch = asyncio.run(provider.generate(PDSearchRequest(
        model_name="qwen", total_gpus=4, aic_system_name="b60", aic_isl=2048, aic_cli_timeout_seconds=9,
    ).model_dump(mode="json")))

    assert seen["command"][:3] == ["aic", "cli", "exp"]
    assert seen["timeout"] == 9
    assert seen["experiment"]["serving_mode"] == "disagg"
    assert seen["experiment"]["prefill_system_name"] == "b60"
    assert batch.provider_version == "test-v1"
    assert batch.candidates == [{"prefill_tp": 2, "prefill_replicas": 1, "decode_tp": 1, "decode_replicas": 2}]


def test_aic_cli_provider_reports_validation_and_cli_errors() -> None:
    provider = AIConfiguratorCLIProvider("aic")
    try:
        asyncio.run(provider.generate(PDSearchRequest(model_name="qwen").model_dump(mode="json")))
    except ValueError as error:
        assert str(error) == "aic_system_name is required for AI Configurator CLI generation"
    else:
        raise AssertionError("missing AIC system name should fail")

    def failed_runner(command, **kwargs):
        return subprocess.CompletedProcess(command, 3, "", "invalid model")

    failing = AIConfiguratorCLIProvider("aic", runner=failed_runner)
    try:
        asyncio.run(failing.generate(PDSearchRequest(model_name="qwen", aic_system_name="b60").model_dump(mode="json")))
    except RuntimeError as error:
        assert "returncode=3" in str(error)
        assert "invalid model" in str(error)
    else:
        raise AssertionError("CLI failure should be reported")