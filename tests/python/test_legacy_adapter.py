from llm_d_bench.core.run_models import RunType
from llm_d_bench.migration.legacy_runs import build_run_from_legacy_payload


def test_legacy_payload_builds_run_with_default_workload() -> None:
    payload = {
        "model_name": "qwen",
        "guide_ref": "intelligent-routing",
        "cluster_id": "c1",
    }
    run = build_run_from_legacy_payload(run_type=RunType.BENCHMARK, payload=payload)
    assert run.type == RunType.BENCHMARK
    assert len(run.guides) == 1
    assert len(run.workloads) == 1
    assert len(run.cases) == 1
