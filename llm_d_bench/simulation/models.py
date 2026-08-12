"""Persisted simulation task schema."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, field_validator


class ArtifactModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    kind: str
    path: str
    media_type: str


class ResultModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    run_id: str
    backend: Literal["aiperf", "trace-replayer"]
    backend_version: str | None
    summary: dict[str, Any]
    artifacts: list[ArtifactModel]
    per_request: list[dict[str, Any]]
    backend_metrics: dict[str, Any]
    warnings: list[str]


class SimulationConfigModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    backend: Literal["aiperf", "trace-replayer"]
    backend_options: dict[str, Any]
    duration_seconds: float
    num_requests: None
    stream: bool
    warmup_enabled: Literal[False]
    grace_period_seconds: float


class DatasetModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    name: str | None = None
    scenario: Literal["chat", "api-calling", "coding"] | None = None
    tokenizer: str | None


class TraceModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    path: str
    format: Literal[
        "mooncake_trace",
        "bailian_trace",
        "baseten_trace",
        "burst_gpt_trace",
        "weka_public_dataset",
    ]
    fixed_schedule: bool
    timeout_seconds: float
    synthesis_speedup_ratio: float
    start_seconds: float = 0
    end_seconds: float | None = None


class PromptModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    type: Literal["trace"]
    dataset: DatasetModel
    trace: TraceModel


class TaskModel(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True)
    id: str
    name: str
    description: str
    scenario: Literal["chat", "api-calling", "coding"]
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    endpoint_mode: Literal["external", "in-cluster"] = "external"
    endpoint_namespace: str | None = None
    endpoint_service: str | None = None
    endpoint_url: str
    model_name: str
    simulation: SimulationConfigModel
    prompt: PromptModel
    task_dir: str
    progress_percent: float
    progress_message: str
    logs: list[str]
    result: ResultModel | None
    error_message: str | None
    created_at: str
    started_at: str | None
    completed_at: str | None
    owner_pid: int | None
    owner_instance_id: str | None

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        if len(value) != 8 or any(character not in "0123456789abcdef" for character in value):
            raise ValueError("task id must be 8 lowercase hexadecimal characters")
        return value

    @field_validator("created_at", "started_at", "completed_at")
    @classmethod
    def validate_timestamp(cls, value: str | None) -> str | None:
        if value is not None:
            datetime.fromisoformat(value.replace("Z", "+00:00"))
        return value
