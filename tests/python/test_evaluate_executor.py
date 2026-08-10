import asyncio

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunType, default_workload_snapshot, stable_hash
from llm_d_bench.services.evaluate_executor import OptimalBenchSuiteCoreExecutor


def test_metric_units_include_normalized_throughput_and_latency() -> None:
    units = OptimalBenchSuiteCoreExecutor._metric_units(
        {
            "throughput_rps": 1.0,
            "output_throughput_tps": 44.8,
            "request_latency_p50_ms": 1121.1,
            "unrelated": "ignored",
        }
    )

    assert units == {
        "throughput_rps": "requests/s",
        "output_throughput_tps": "tokens/s",
        "request_latency_p50_ms": "ms",
    }


def test_executor_normalizes_runtime_evidence_reference_strings() -> None:
    guide = RunGuide(id="guide-id", guide_ref="test-guide", model_id="test-model")
    workload = default_workload_snapshot()
    run = Run(
        id="run-id",
        type=RunType.SUITE,
        input_spec={},
        input_hash=stable_hash({}),
        guides=[guide],
        workloads=[
            {
                "id": "workload-id",
                "workload_id": "workload",
                "workload_ordinal": 0,
                "workload_snapshot": workload,
                "workload_snapshot_hash": stable_hash(workload),
            }
        ],
    )
    case = RunCase(
        id="case-id",
        run_id=run.id,
        guide_id=guide.id,
        workload_id="workload",
        workload_ordinal=0,
        workload_snapshot=workload,
        workload_snapshot_hash=stable_hash(workload),
        input_hash=stable_hash({"case": "case-id"}),
    )

    async def suite_core(*_args):
        return {
            "status": "completed",
            "scenario_results": [
                {"metrics": {"throughput_rps": 1.0}, "measurement_kind": "deterministic_test_model"}
            ],
            "evidence_refs": ["command-evidence://hashed", {"ref": "e2e://probe"}],
        }

    result = asyncio.run(OptimalBenchSuiteCoreExecutor(suite_core).execute(run, case))

    assert result.evidence_refs == [{"ref": "command-evidence://hashed"}, {"ref": "e2e://probe"}]
    assert result.measurement_kind == "deterministic_test_model"
