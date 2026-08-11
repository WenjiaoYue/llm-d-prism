"""State machine for unified Run lifecycle."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, Set

from llm_d_bench.core.run_models import (
    ProblemDetailsModel,
    Run,
    RunEvent,
    RunStatus,
    TERMINAL_RUN_STATUSES,
)


ALLOWED_RUN_TRANSITIONS: Dict[RunStatus, Set[RunStatus]] = {
    RunStatus.DRAFT: {RunStatus.QUEUED, RunStatus.CANCELLED},
    RunStatus.QUEUED: {RunStatus.RUNNING, RunStatus.CANCELLED, RunStatus.FAILED},
    RunStatus.RUNNING: {
        RunStatus.SUCCEEDED,
        RunStatus.PARTIALLY_SUCCEEDED,
        RunStatus.FAILED,
        RunStatus.CANCELLING,
    },
    RunStatus.CANCELLING: {RunStatus.CANCELLED, RunStatus.FAILED},
    RunStatus.SUCCEEDED: set(),
    RunStatus.PARTIALLY_SUCCEEDED: set(),
    RunStatus.FAILED: set(),
    RunStatus.CANCELLED: set(),
}


@dataclass
class InvalidStateTransitionError(Exception):
    from_status: RunStatus
    to_status: RunStatus

    def __str__(self) -> str:
        return f"invalid transition: {self.from_status.value} -> {self.to_status.value}"


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def can_transition(from_status: RunStatus, to_status: RunStatus) -> bool:
    return to_status in ALLOWED_RUN_TRANSITIONS.get(from_status, set())


def apply_run_transition(
    run: Run,
    to_status: RunStatus,
    *,
    reason: str | None = None,
    failure: ProblemDetailsModel | None = None,
) -> RunEvent:
    if not can_transition(run.status, to_status):
        raise InvalidStateTransitionError(from_status=run.status, to_status=to_status)

    previous = run.status
    run.status = to_status
    run.version += 1
    now = _utcnow()

    if to_status == RunStatus.RUNNING and run.started_at is None:
        run.started_at = now
    if to_status in TERMINAL_RUN_STATUSES:
        run.finished_at = now
    if to_status == RunStatus.FAILED and failure is not None:
        run.failure = failure

    return RunEvent(
        run_id=run.id,
        from_status=previous,
        to_status=to_status,
        reason=reason,
        version=run.version,
    )
