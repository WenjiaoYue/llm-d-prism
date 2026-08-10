"""Unified Run models used by benchmark, suite, and search workflows."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
import hashlib
import json
from typing import Any, Dict, List, Optional
from uuid import uuid4

from pydantic import BaseModel, Field, field_validator


SENSITIVE_KEYS = {
    "token",
    "access_token",
    "refresh_token",
    "authorization",
    "api_key",
    "password",
    "secret",
    "kubeconfig",
}


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _sanitize_for_hash(value: Any) -> Any:
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        for key, item in value.items():
            if str(key).lower() in SENSITIVE_KEYS:
                out[key] = "<redacted>"
            else:
                out[key] = _sanitize_for_hash(item)
        return out
    if isinstance(value, list):
        return [_sanitize_for_hash(item) for item in value]
    return value


def stable_hash(payload: Dict[str, Any]) -> str:
    cleaned = _sanitize_for_hash(payload)
    serialized = json.dumps(cleaned, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


class RunType(str, Enum):
    BENCHMARK = "benchmark"
    SUITE = "suite"
    SEARCH = "search"
    DEPLOYMENT_VALIDATION = "deployment_validation"
    SIMULATION = "simulation"


class RunStatus(str, Enum):
    DRAFT = "draft"
    QUEUED = "queued"
    RUNNING = "running"
    SUCCEEDED = "succeeded"
    PARTIALLY_SUCCEEDED = "partially_succeeded"
    FAILED = "failed"
    CANCELLING = "cancelling"
    CANCELLED = "cancelled"


TERMINAL_RUN_STATUSES = {
    RunStatus.SUCCEEDED,
    RunStatus.PARTIALLY_SUCCEEDED,
    RunStatus.FAILED,
    RunStatus.CANCELLED,
}


class ProblemDetailsModel(BaseModel):
    status: int
    title: str
    detail: Optional[str] = None
    type: str = "about:blank"
    code: Optional[str] = None


class RunGuide(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    guide_ref: str
    guide_variant: Optional[str] = None
    model_id: Optional[str] = None
    deployment_config: Dict[str, Any] = Field(default_factory=dict)


class RunWorkload(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    workload_id: str
    version: str = "v1"
    workload_ordinal: int
    workload_snapshot: Dict[str, Any]
    workload_snapshot_hash: str
    dataset_ref: Optional[str] = None
    sla_snapshot: Dict[str, Any] = Field(default_factory=dict)


class RunCase(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    run_id: str
    guide_id: str
    workload_id: str
    workload_ordinal: int
    workload_snapshot: Dict[str, Any]
    workload_snapshot_hash: str
    status: RunStatus = RunStatus.QUEUED
    attempt: int = 1
    parent_case_id: Optional[str] = None
    dataset_ref: Optional[str] = None
    sla_snapshot: Dict[str, Any] = Field(default_factory=dict)
    input_hash: str
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    failure: Optional[ProblemDetailsModel] = None
    diagnostics_snapshot: Optional[Dict[str, Any]] = None


class RunResult(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    run_id: str
    run_case_id: str
    guide_id: str
    workload_id: str
    measurement_kind: str = "measured"
    metrics: Dict[str, Any] = Field(default_factory=dict)
    units: Dict[str, str] = Field(default_factory=dict)
    artifact_refs: List[str] = Field(default_factory=list)
    deployment_config_signature: Optional[str] = None
    evidence_refs: List[Dict[str, Any]] = Field(default_factory=list)
    quality: Dict[str, Any] = Field(default_factory=dict)
    warnings: List[str] = Field(default_factory=list)
    created_at: datetime = Field(default_factory=utcnow)


class RunEvent(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    run_id: str
    from_status: Optional[RunStatus] = None
    to_status: RunStatus
    reason: Optional[str] = None
    created_at: datetime = Field(default_factory=utcnow)
    version: int


class Run(BaseModel):
    id: str = Field(default_factory=lambda: str(uuid4()))
    type: RunType
    status: RunStatus = RunStatus.DRAFT
    parent_run_id: Optional[str] = None
    cluster_id: str = "default-cluster"
    input_spec: Dict[str, Any]
    input_hash: str
    provenance: Dict[str, Any] = Field(default_factory=dict)
    guides: List[RunGuide] = Field(default_factory=list)
    workloads: List[RunWorkload] = Field(default_factory=list)
    cases: List[RunCase] = Field(default_factory=list)
    results: List[RunResult] = Field(default_factory=list)
    created_by: str = "system"
    created_at: datetime = Field(default_factory=utcnow)
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None
    failure: Optional[ProblemDetailsModel] = None
    version: int = 1

    @field_validator("guides")
    @classmethod
    def validate_guides(cls, value: List[RunGuide]) -> List[RunGuide]:
        if not value:
            raise ValueError("run must include at least one guide")
        return value

    @field_validator("workloads")
    @classmethod
    def validate_workloads(cls, value: List[RunWorkload]) -> List[RunWorkload]:
        if not value:
            raise ValueError("run must include at least one workload")
        return value


def default_workload_snapshot() -> Dict[str, Any]:
    return {
        "name": "default-workload",
        "avg_input_tokens": 1024,
        "avg_output_tokens": 256,
        "qps": 1,
    }


def create_shared_workloads(workloads: List[Dict[str, Any]]) -> List[RunWorkload]:
    normalized = workloads or [default_workload_snapshot()]
    out: List[RunWorkload] = []
    for idx, workload in enumerate(normalized):
        snapshot = workload.copy()
        workload_id = str(snapshot.get("workload_id") or snapshot.get("id") or f"workload-{idx + 1}")
        snapshot_hash = stable_hash(snapshot)
        out.append(
            RunWorkload(
                workload_id=workload_id,
                version=str(snapshot.get("version") or "v1"),
                workload_ordinal=idx,
                workload_snapshot=snapshot,
                workload_snapshot_hash=snapshot_hash,
                dataset_ref=snapshot.get("dataset_ref"),
                sla_snapshot=snapshot.get("sla") or {},
            )
        )
    return out


def expand_run_cases(run_id: str, guides: List[RunGuide], workloads: List[RunWorkload]) -> List[RunCase]:
    cases: List[RunCase] = []
    for guide in guides:
        for workload in workloads:
            case_input = {
                "run_id": run_id,
                "guide_id": guide.id,
                "workload_id": workload.workload_id,
                "workload_snapshot_hash": workload.workload_snapshot_hash,
                "guide_ref": guide.guide_ref,
                "guide_variant": guide.guide_variant,
            }
            cases.append(
                RunCase(
                    run_id=run_id,
                    guide_id=guide.id,
                    workload_id=workload.workload_id,
                    workload_ordinal=workload.workload_ordinal,
                    workload_snapshot=workload.workload_snapshot,
                    workload_snapshot_hash=workload.workload_snapshot_hash,
                    dataset_ref=workload.dataset_ref,
                    sla_snapshot=workload.sla_snapshot,
                    input_hash=stable_hash(case_input),
                )
            )
    return cases
