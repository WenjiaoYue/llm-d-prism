import json

import pytest

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunType, stable_hash
from llm_d_bench.deploy.evaluate_adapter import deployment_create_request_from_run_case


def _run_models() -> tuple[Run, RunGuide, RunCase]:
    guide = RunGuide(
        id="guide-1",
        guide_ref="optimized-baseline",
        guide_variant="xpu",
        model_id="qwen",
        deployment_config={"replicas": 1, "parallelism": {"tensor": 2}},
    )
    run = Run(
        id="run-1",
        type=RunType.SUITE,
        cluster_id="xpu-cluster",
        input_spec={},
        input_hash=stable_hash({}),
        provenance={"actor": "evaluate"},
        guides=[guide],
        workloads=[
            {
                "workload_id": "sanity-random",
                "workload_ordinal": 0,
                "workload_snapshot": {"qps": 1},
                "workload_snapshot_hash": stable_hash({"qps": 1}),
            }
        ],
    )
    case = RunCase(
        id="case-1",
        run_id=run.id,
        guide_id=guide.id,
        workload_id="sanity-random",
        workload_ordinal=0,
        workload_snapshot={"qps": 1},
        workload_snapshot_hash=stable_hash({"qps": 1}),
        dataset_ref="dataset://sanity",
        sla_snapshot={"p99_ms": 1000},
        input_hash="case-input-hash",
    )
    return run, guide, case


def test_converts_evaluate_configuration_to_deploy_create_request() -> None:
    run, guide, case = _run_models()

    request = deployment_create_request_from_run_case(run, guide, case)

    artifact = request.configuration_artifacts[0]
    assert request.input_schema_version == "evaluate-deployment-create-request.v1"
    assert artifact.provider_ref == "optimized-baseline"
    assert artifact.schema_version == "evaluate-deployment-config.v1"
    assert artifact.checksum == f"sha256:{stable_hash(guide.deployment_config)}"
    assert json.loads(artifact.content) == guide.deployment_config
    assert request.deployment_policy.value == {"cluster_id": "xpu-cluster"}
    assert request.provenance == {
        "actor": "evaluate",
        "evaluate_run_id": "run-1",
        "run_case_id": "case-1",
        "guide_id": "guide-1",
        "guide_variant": "xpu",
        "model_id": "qwen",
        "case_input_hash": "case-input-hash",
    }


def test_rejects_run_case_from_a_different_guide_or_run() -> None:
    run, guide, case = _run_models()

    with pytest.raises(ValueError, match="supplied guide"):
        deployment_create_request_from_run_case(
            run,
            guide.model_copy(update={"id": "other-guide"}),
            case,
        )
    with pytest.raises(ValueError, match="supplied run"):
        deployment_create_request_from_run_case(
            run.model_copy(update={"id": "other-run"}),
            guide,
            case,
        )