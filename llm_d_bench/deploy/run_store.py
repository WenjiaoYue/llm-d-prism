"""Durable storage for Deploy-owned configuration runs and executions."""

from __future__ import annotations

import json
import threading
from pathlib import Path

from llm_d_bench.deploy.contracts import DeploymentCase, DeploymentExecution, DeploymentRun


class DeploymentRunStoreError(Exception):
    """Base error for the Deploy run store."""


class JsonDeploymentRunStore:
    def __init__(self, base_dir: str = ".llm_d_bench/deploy_store") -> None:
        self._base = Path(base_dir)
        self._runs_dir = self._base / "runs"
        self._executions_dir = self._base / "executions"
        self._runs_dir.mkdir(parents=True, exist_ok=True)
        self._executions_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def create_run(self, run: DeploymentRun) -> DeploymentRun:
        with self._lock:
            path = self._run_path(run.id)
            if path.exists():
                raise DeploymentRunStoreError(f"deployment run already exists: {run.id}")
            self._write(path, run.model_dump(mode="json"))
            return run

    def get_run(self, run_id: str) -> DeploymentRun | None:
        path = self._run_path(run_id)
        return DeploymentRun.model_validate(self._read(path)) if path.exists() else None

    def list_runs(self) -> list[DeploymentRun]:
        runs = [DeploymentRun.model_validate(self._read(path)) for path in self._runs_dir.glob("*.json")]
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

    def save_execution(self, execution: DeploymentExecution) -> DeploymentExecution:
        with self._lock:
            self._write(self._execution_path(execution.execution_id), execution.model_dump(mode="json"))
            return execution

    def get_execution(self, execution_id: str) -> DeploymentExecution | None:
        path = self._execution_path(execution_id)
        return DeploymentExecution.model_validate(self._read(path)) if path.exists() else None

    def _run_path(self, run_id: str) -> Path:
        return self._runs_dir / f"{run_id}.json"

    def _execution_path(self, execution_id: str) -> Path:
        return self._executions_dir / f"{execution_id}.json"

    @staticmethod
    def _read(path: Path) -> dict:
        return json.loads(path.read_text(encoding="utf-8"))

    @staticmethod
    def _write(path: Path, payload: dict) -> None:
        path.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")