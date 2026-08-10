from llm_d_bench.core.run_models import RunGuide, create_shared_workloads, expand_run_cases


def test_expand_run_cases_cartesian_product() -> None:
    guides = [
        RunGuide(guide_ref="g1"),
        RunGuide(guide_ref="g2"),
    ]
    workloads = create_shared_workloads(
        [
            {"workload_id": "w1", "qps": 2},
            {"workload_id": "w2", "qps": 4},
        ]
    )
    cases = expand_run_cases("run-1", guides, workloads)
    assert len(cases) == 4

    by_workload = {}
    for case in cases:
        by_workload.setdefault(case.workload_id, set()).add(case.workload_snapshot_hash)

    assert len(by_workload["w1"]) == 1
    assert len(by_workload["w2"]) == 1
