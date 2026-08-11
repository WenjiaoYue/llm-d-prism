"""Durable JSON-based RunStore with append-only event logs."""

from __future__ import annotations

import json
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from llm_d_bench.core.publication_models import PublicationStatus, ResultPublication, publication_utcnow
from llm_d_bench.core.run_models import (
    ProblemDetailsModel,
    Run,
    RunCase,
    RunEvent,
    RunResult,
    RunStatus,
)
from llm_d_bench.core.run_state import InvalidStateTransitionError, apply_run_transition


class RunStoreError(Exception):
    """Base run store exception."""


class VersionConflictError(RunStoreError):
    """Raised when optimistic version check fails."""


@dataclass
class LegacyMapping:
    source_system: str
    legacy_id: str
    run_id: str
    created_at: str


class JsonRunStore:
    """A lightweight durable store suitable for Phase 1 bring-up."""

    def __init__(self, base_dir: str = ".llm_d_bench/run_store") -> None:
        self._base = Path(base_dir)
        self._runs_dir = self._base / "runs"
        self._events_dir = self._base / "events"
        self._publications_dir = self._base / "publications"
        self._idempotency_file = self._base / "idempotency.json"
        self._legacy_map_file = self._base / "legacy_map.json"
        self._lock = threading.Lock()
        self._runs_dir.mkdir(parents=True, exist_ok=True)
        self._events_dir.mkdir(parents=True, exist_ok=True)
        self._publications_dir.mkdir(parents=True, exist_ok=True)
        if not self._idempotency_file.exists():
            self._write_json(self._idempotency_file, {})
        if not self._legacy_map_file.exists():
            self._write_json(self._legacy_map_file, {})

    def create_run(self, run: Run) -> Run:
        with self._lock:
            path = self._run_path(run.id)
            if path.exists():
                raise RunStoreError(f"run already exists: {run.id}")
            self._write_json(path, run.model_dump(mode="json"))
            self._append_event(
                RunEvent(
                    run_id=run.id,
                    from_status=None,
                    to_status=run.status,
                    reason="run_created",
                    version=run.version,
                )
            )
            return run

    def get_run(self, run_id: str) -> Run | None:
        path = self._run_path(run_id)
        if not path.exists():
            return None
        payload = self._read_json(path)
        return Run.model_validate(payload)

    def get_idempotent_run(self, operation: str, key: str, request_hash: str) -> Run | None:
        entry = self._read_json(self._idempotency_file).get(self._idempotency_key(operation, key))
        if entry is None:
            return None
        if entry["request_hash"] != request_hash:
            raise RunStoreError("Idempotency-Key was already used with a different request payload")
        return self.get_run(entry["run_id"])

    def record_idempotent_run(self, operation: str, key: str, request_hash: str, run_id: str) -> None:
        with self._lock:
            records = self._read_json(self._idempotency_file)
            record_key = self._idempotency_key(operation, key)
            existing = records.get(record_key)
            if existing is not None and existing["request_hash"] != request_hash:
                raise RunStoreError("Idempotency-Key was already used with a different request payload")
            records[record_key] = {"request_hash": request_hash, "run_id": run_id}
            self._write_json(self._idempotency_file, records)

    def list_runs(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        status: RunStatus | None = None,
    ) -> list[Run]:
        runs: list[Run] = []
        for file_path in self._runs_dir.glob("*.json"):
            payload = self._read_json(file_path)
            run = Run.model_validate(payload)
            if status and run.status != status:
                continue
            runs.append(run)
        runs.sort(key=lambda run: (run.created_at, run.id), reverse=True)
        return runs[offset : offset + limit]

    def transition_run(
        self,
        run_id: str,
        to_status: RunStatus,
        *,
        expected_version: int | None = None,
        reason: str | None = None,
        failure: ProblemDetailsModel | None = None,
    ) -> Run:
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise RunStoreError(f"run not found: {run_id}")

            if expected_version is not None and run.version != expected_version:
                raise VersionConflictError(
                    f"version mismatch for run {run_id}: expected {expected_version}, got {run.version}"
                )

            event = apply_run_transition(run, to_status, reason=reason, failure=failure)
            self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
            self._append_event(event)
            return run

    def list_events(self, run_id: str) -> list[RunEvent]:
        path = self._event_path(run_id)
        if not path.exists():
            return []
        events: list[RunEvent] = []
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                events.append(RunEvent.model_validate(json.loads(line)))
        return events

    def update_case_status(
        self,
        run_id: str,
        case_id: str,
        status: RunStatus,
        *,
        failure: ProblemDetailsModel | None = None,
    ) -> Run:
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise RunStoreError(f"run not found: {run_id}")

            case = next((item for item in run.cases if item.id == case_id), None)
            if case is None:
                raise RunStoreError(f"run case not found: {case_id}")

            case.status = status
            case.failure = failure
            if status == RunStatus.RUNNING and case.started_at is None:
                case.started_at = datetime.now(UTC)
            if status in {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED}:
                case.finished_at = datetime.now(UTC)

            run.version += 1
            self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
            return run

    def update_case_diagnostics(self, run_id: str, case_id: str, snapshot: dict) -> Run:
        """Persist the redacted Kubernetes state captured before cleanup."""
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise RunStoreError(f"run not found: {run_id}")
            case = next((item for item in run.cases if item.id == case_id), None)
            if case is None:
                raise RunStoreError(f"run case not found: {case_id}")
            case.diagnostics_snapshot = snapshot
            run.version += 1
            self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
            return run

    def record_case_result(self, run_id: str, case_id: str, result: RunResult) -> Run:
        """Persist the measured result before marking its case successful."""
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise RunStoreError(f"run not found: {run_id}")

            case = next((item for item in run.cases if item.id == case_id), None)
            if case is None:
                raise RunStoreError(f"run case not found: {case_id}")
            if result.run_id != run_id or result.run_case_id != case_id:
                raise RunStoreError("run result does not belong to the supplied run case")

            run.results = [item for item in run.results if item.run_case_id != case_id]
            run.results.append(result)
            case.status = RunStatus.SUCCEEDED
            case.failure = None
            if case.started_at is None:
                case.started_at = datetime.now(UTC)
            case.finished_at = datetime.now(UTC)
            run.version += 1
            self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
            return run

    def retry_failed_case(self, run_id: str, case_id: str) -> RunCase:
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise RunStoreError(f"run not found: {run_id}")

            parent = next((item for item in run.cases if item.id == case_id), None)
            if parent is None:
                raise RunStoreError(f"run case not found: {case_id}")
            root_case_id = parent.parent_case_id or parent.id
            attempts = [item for item in run.cases if (item.parent_case_id or item.id) == root_case_id]
            latest_attempt = max(attempts, key=lambda item: item.attempt)
            if latest_attempt.id != parent.id:
                raise RunStoreError(f"only the latest case attempt may be retried: {case_id}")
            if parent.status != RunStatus.FAILED:
                raise RunStoreError(f"only failed cases may be retried: {case_id}")

            retry = parent.model_copy(
                update={
                    "id": None,
                    "status": RunStatus.QUEUED,
                    "attempt": latest_attempt.attempt + 1,
                    "parent_case_id": root_case_id,
                    "started_at": None,
                    "finished_at": None,
                    "failure": None,
                }
            )
            retry = RunCase.model_validate(retry.model_dump(exclude_none=True))
            run.cases.append(retry)
            previous_status = run.status
            run.status = RunStatus.QUEUED
            run.finished_at = None
            run.failure = None
            run.version += 1
            self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
            self._append_event(
                RunEvent(
                    run_id=run.id,
                    from_status=previous_status,
                    to_status=RunStatus.QUEUED,
                    reason=f"failed case retry accepted: {case_id}",
                    version=run.version,
                )
            )
            return retry

    def link_legacy_id(self, source_system: str, legacy_id: str, run_id: str) -> None:
        with self._lock:
            mapping = self._read_json(self._legacy_map_file)
            key = self._legacy_key(source_system, legacy_id)
            if key in mapping:
                return
            mapping[key] = LegacyMapping(
                source_system=source_system,
                legacy_id=legacy_id,
                run_id=run_id,
                created_at=datetime.now(UTC).isoformat(),
            ).__dict__
            self._write_json(self._legacy_map_file, mapping)

    def create_publication(self, publication: ResultPublication) -> ResultPublication:
        with self._lock:
            path = self._publication_path(publication.id)
            if path.exists():
                raise RunStoreError(f"publication already exists: {publication.id}")
            self._write_json(path, publication.model_dump(mode="json"))
            return publication

    def get_publication(self, publication_id: str) -> ResultPublication | None:
        path = self._publication_path(publication_id)
        if not path.exists():
            return None
        return ResultPublication.model_validate(self._read_json(path))

    def get_publication_by_payload_hash(self, run_id: str, payload_hash: str) -> ResultPublication | None:
        for path in self._publications_dir.glob("*.json"):
            publication = ResultPublication.model_validate(self._read_json(path))
            if publication.run_id == run_id and publication.payload_hash == payload_hash:
                return publication
        return None

    def list_publications(self, run_id: str) -> list[ResultPublication]:
        publications = [
            ResultPublication.model_validate(self._read_json(path)) for path in self._publications_dir.glob("*.json")
        ]
        return sorted(
            (publication for publication in publications if publication.run_id == run_id),
            key=lambda publication: (publication.created_at, publication.id),
            reverse=True,
        )

    def get_latest_publication(self, run_id: str) -> ResultPublication | None:
        publications = self.list_publications(run_id)
        return publications[0] if publications else None

    def update_publication(
        self,
        publication_id: str,
        *,
        status: PublicationStatus,
        prism_run_id: str | None = None,
        prism_state: str | None = None,
        failure_code: str | None = None,
        failure_detail: str | None = None,
    ) -> ResultPublication:
        with self._lock:
            publication = self.get_publication(publication_id)
            if publication is None:
                raise RunStoreError(f"publication not found: {publication_id}")
            publication.status = status
            publication.prism_run_id = prism_run_id
            publication.prism_state = prism_state
            publication.failure_code = failure_code
            publication.failure_detail = failure_detail
            publication.updated_at = publication_utcnow()
            publication.version += 1
            self._write_json(self._publication_path(publication.id), publication.model_dump(mode="json"))
            return publication

    def resolve_legacy_id(self, source_system: str, legacy_id: str) -> str | None:
        mapping = self._read_json(self._legacy_map_file)
        entry = mapping.get(self._legacy_key(source_system, legacy_id))
        if not entry:
            return None
        return entry.get("run_id")

    def recover_incomplete_runs(self) -> dict[str, int]:
        summary = {
            "examined": 0,
            "updated": 0,
            "queued_for_resume": 0,
            "running_to_failed": 0,
        }
        for run in self.list_runs(limit=10_000):
            summary["examined"] += 1
            if run.status == RunStatus.QUEUED:
                summary["queued_for_resume"] += 1
                continue
            if run.status not in {RunStatus.RUNNING, RunStatus.CANCELLING}:
                continue
            failure = ProblemDetailsModel(
                status=500,
                title="run recovery required",
                detail="control-plane restart detected; active execution and cleanup cannot be safely resumed",
                code="recovery_failed",
            )
            try:
                for case in run.cases:
                    if case.status not in {RunStatus.SUCCEEDED, RunStatus.FAILED, RunStatus.CANCELLED}:
                        case.status = RunStatus.FAILED
                        case.failure = failure
                        case.finished_at = datetime.now(UTC)
                run.version += 1
                self._write_json(self._run_path(run.id), run.model_dump(mode="json"))
                self.transition_run(run.id, RunStatus.FAILED, reason="recovery", failure=failure)
                summary["updated"] += 1
                summary["running_to_failed"] += 1
            except InvalidStateTransitionError:
                continue
        return summary

    def _run_path(self, run_id: str) -> Path:
        return self._runs_dir / f"{run_id}.json"

    def _event_path(self, run_id: str) -> Path:
        return self._events_dir / f"{run_id}.jsonl"

    def _publication_path(self, publication_id: str) -> Path:
        return self._publications_dir / f"{publication_id}.json"

    @staticmethod
    def _write_json(path: Path, payload: dict) -> None:
        path.write_text(json.dumps(payload, indent=2, ensure_ascii=True), encoding="utf-8")

    @staticmethod
    def _read_json(path: Path) -> dict:
        return json.loads(path.read_text(encoding="utf-8"))

    def _append_event(self, event: RunEvent) -> None:
        path = self._event_path(event.run_id)
        with path.open("a", encoding="utf-8") as file_obj:
            file_obj.write(json.dumps(event.model_dump(mode="json"), ensure_ascii=True) + "\n")

    @staticmethod
    def _legacy_key(source_system: str, legacy_id: str) -> str:
        return f"{source_system}:{legacy_id}"

    @staticmethod
    def _idempotency_key(operation: str, key: str) -> str:
        return f"{operation}:{key}"
