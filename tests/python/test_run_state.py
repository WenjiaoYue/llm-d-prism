import pytest

from llm_d_bench.core.run_models import Run, RunGuide, RunStatus, RunType, create_shared_workloads, stable_hash
from llm_d_bench.core.run_state import InvalidStateTransitionError, apply_run_transition


def _make_run() -> Run:
    workloads = create_shared_workloads([{"workload_id": "w1", "qps": 1}])
    spec = {"guides": [{"guide_ref": "g1"}], "workloads": [{"workload_id": "w1"}]}
    return Run(
        type=RunType.BENCHMARK,
        input_spec=spec,
        input_hash=stable_hash(spec),
        guides=[RunGuide(guide_ref="g1")],
        workloads=workloads,
    )


def test_run_state_transitions_happy_path() -> None:
    run = _make_run()
    apply_run_transition(run, RunStatus.QUEUED)
    apply_run_transition(run, RunStatus.RUNNING)
    apply_run_transition(run, RunStatus.SUCCEEDED)
    assert run.status == RunStatus.SUCCEEDED
    assert run.started_at is not None
    assert run.finished_at is not None


def test_run_state_invalid_transition_returns_error() -> None:
    run = _make_run()
    with pytest.raises(InvalidStateTransitionError):
        apply_run_transition(run, RunStatus.SUCCEEDED)
