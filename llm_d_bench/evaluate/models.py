"""Typed contracts for multi-workload Evaluation orchestration."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator


class RuntimeSpec(BaseModel):
    http_proxy: str = Field(default="", max_length=1000)
    https_proxy: str = Field(default="", max_length=1000)
    no_proxy: str = Field(default="", max_length=2000)


class BenchmarkSpec(BaseModel):
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    parallelism: int = Field(default=1, ge=1, le=32)
    wait_timeout_seconds: int = Field(default=7200, ge=1, le=14400)
    accelerator_profile: str | None = Field(
        default=None, max_length=253, pattern=r"^[a-z0-9]([-.a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-.a-z0-9]*[a-z0-9])?)+$"
    )
    storage_class_name: str | None = Field(
        default=None, max_length=253, pattern=r"^[a-z0-9]([-.a-z0-9]*[a-z0-9])?$"
    )


class BenchmarkSource(BaseModel):
    repository: str = Field(min_length=1, max_length=500, pattern=r"^https://[^\s@]+$")
    revision: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")


class BenchmarkPlan(BaseModel):
    id: str = Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
    configuration_artifact_id: str = Field(min_length=36, max_length=36)
    benchmark: BenchmarkSpec = Field(default_factory=BenchmarkSpec)
    include_baseline: bool = True
    baseline_type: Literal["direct-vllm", "router-neutral", "router-round-robin", "optimized-baseline"] = "direct-vllm"
    baseline_types: list[Literal["direct-vllm", "router-neutral", "router-round-robin", "optimized-baseline"]] = Field(
        default_factory=list, max_length=3
    )
    preserve_deployment: bool = False

    @model_validator(mode="after")
    def normalize_baseline_types(self) -> BenchmarkPlan:
        if not self.include_baseline:
            self.baseline_types = []
            return self
        requested = self.baseline_types or [self.baseline_type]
        normalized = ["router-neutral" if item == "router-round-robin" else item for item in requested]
        self.baseline_types = list(dict.fromkeys(normalized))
        self.baseline_type = self.baseline_types[0]
        return self


class EvaluationCreateRequest(BaseModel):
    name: str = Field(default="Evaluation", min_length=1, max_length=200)
    cluster_session_id: str = Field(min_length=36, max_length=36)
    runtime: RuntimeSpec = Field(default_factory=RuntimeSpec)
    benchmark_source: BenchmarkSource | None = None
    benchmark_plans: list[BenchmarkPlan] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def unique_workload_ids(self) -> EvaluationCreateRequest:
        ids = [plan.id for plan in self.benchmark_plans]
        if len(ids) != len(set(ids)):
            raise ValueError("benchmark plan ids must be unique")
        return self