"""Durable storage for Deploy-owned configuration runs and executions."""

from __future__ import annotations

import json
import shutil
import threading
from pathlib import Path
from uuid import uuid4

from llm_d_bench.deploy.contracts import (
    DeploymentCase,
    DeploymentExecution,
    DeploymentMetadata,
    DeploymentMetadataUpdateRequest,
    DeploymentRun,
    utcnow,
)


class DeploymentRunStoreError(Exception):
    """Base error for the Deploy run store."""


class JsonDeploymentRunStore:
    def __init__(self, base_dir: str | Path | None = None) -> None:
        self._base = Path(base_dir) if base_dir is not None else Path.home() / ".llm-d-bench" / "deploy"
        self._runs_dir = self._base / "runs"
        self._executions_dir = self._base / "executions"
        self._runs_dir.mkdir(parents=True, exist_ok=True)
        self._executions_dir.mkdir(parents=True, exist_ok=True)
        if base_dir is None:
            self._migrate_legacy_records()
        self._lock = threading.Lock()

    def _migrate_legacy_records(self) -> None:
        legacy_base = Path.cwd() / ".llm_d_bench" / "deploy_store"
        for source_dir, target_dir in (
            (legacy_base / "runs", self._runs_dir),
            (legacy_base / "executions", self._executions_dir),
        ):
            if not source_dir.is_dir():
                continue
            for source in source_dir.glob("*.json"):
                target = target_dir / source.name
                if not target.exists():
                    shutil.copy2(source, target)

    def create_run(self, run: DeploymentRun) -> DeploymentRun:
        with self._lock:
            path = self._run_path(run.id)
            if path.exists():
                raise DeploymentRunStoreError(f"deployment run already exists: {run.id}")
            self._write(path, run.model_dump(mode="json"))
            return run

    def get_run(self, run_id: str) -> DeploymentRun | None:
        path = self._run_path(run_id)
        return self._load(path, DeploymentRun) if path.exists() else None

    def list_runs(self) -> list[DeploymentRun]:
        runs = [
            run
            for path in self._runs_dir.glob("*.json")
            if (run := self._load(path, DeploymentRun)) is not None
        ]
        return sorted(runs, key=lambda run: (run.created_at, run.id))

    def save_run(self, run: DeploymentRun) -> DeploymentRun:
        with self._lock:
            if not self._run_path(run.id).exists():
                raise DeploymentRunStoreError(f"deployment run not found: {run.id}")
            self._write(self._run_path(run.id), run.model_dump(mode="json"))
            return run

    def get_case(self, run_id: str, case_id: str) -> DeploymentCase | None:
        run = self.get_run(run_id)
        return next((case for case in run.cases if case.id == case_id), None) if run else None

    def save_execution(
        self, execution: DeploymentExecution, *, preserve_metadata: bool = True
    ) -> DeploymentExecution:
        """Persist a deployment execution produced by lifecycle code.

        Lifecycle writers rebuild an execution from provider output and never
        own user metadata, so the persisted metadata is carried forward unless a
        caller explicitly takes ownership of it.
        """
        with self._lock:
            path = self._execution_path(execution.execution_id)
            if preserve_metadata:
                persisted = self._load(path, DeploymentExecution) if path.exists() else None
                if persisted is not None:
                    execution.metadata = persisted.metadata
            self._write(path, execution.model_dump(mode="json"))
            return execution

    def update_execution_metadata(
        self, execution_id: str, request: DeploymentMetadataUpdateRequest
    ) -> DeploymentExecution:
        """Apply an allowlisted metadata patch as one locked read-modify-write."""
        with self._lock:
            path = self._execution_path(execution_id)
            execution = self._load(path, DeploymentExecution) if path.exists() else None
            if execution is None:
                raise DeploymentRunStoreError(f"deployment execution not found: {execution_id}")
            execution.metadata = request.apply(execution.metadata or DeploymentMetadata())
            execution.updated_at = utcnow()
            self._write(path, execution.model_dump(mode="json"))
            return execution

    def get_execution(self, execution_id: str) -> DeploymentExecution | None:
        path = self._execution_path(execution_id)
        return self._load(path, DeploymentExecution) if path.exists() else None

    def list_executions(self) -> list[DeploymentExecution]:
        executions = [
            execution
            for path in self._executions_dir.glob("*.json")
            if (execution := self._load(path, DeploymentExecution)) is not None
        ]
        return sorted(executions, key=lambda item: (getattr(item, "created_at", ""), item.execution_id))

    def delete_execution(self, execution_id: str) -> None:
        """Remove one execution record without touching its sibling executions."""
        with self._lock:
            self._execution_path(execution_id).unlink(missing_ok=True)

    def delete_run(self, run_id: str) -> None:
        with self._lock:
            run = self.get_run(run_id)
            if run is None:
                raise DeploymentRunStoreError(f"deployment run not found: {run_id}")
            self._run_path(run_id).unlink(missing_ok=True)
            for case in run.cases:
                if case.execution_id:
                    self._execution_path(case.execution_id).unlink(missing_ok=True)

    def _run_path(self, run_id: str) -> Path:
        return self._runs_dir / f"{run_id}.json"

    def _execution_path(self, execution_id: str) -> Path:
        return self._executions_dir / f"{execution_id}.json"

    @staticmethod
    def _load(path: Path, model):
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        try:
            return model.model_validate(payload)
        except ValueError:
            return None

    @staticmethod
    def _write(path: Path, payload: dict) -> None:
        """Write a record atomically so an interrupted write cannot truncate it."""
        temporary = path.with_suffix(f".{uuid4()}.tmp")
        try:
            temporary.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)