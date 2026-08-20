"""Typed contracts for multi-workload Evaluation orchestration."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator


class SourceSpec(BaseModel):
    location: str = Field(min_length=1, max_length=1000)
    branch: str = Field(default="", max_length=200)


class RuntimeSpec(BaseModel):
    image_mode: Literal["use-upstream-image", "build-from-source"] = "use-upstream-image"
    image: str = Field(default="ghcr.io/llm-d/llm-d-xpu:v0.8.0", min_length=1, max_length=500)
    build_source_url: str = Field(default="", max_length=1000)
    build_image_name: str = Field(default="", max_length=500)
    http_proxy: str = Field(default="", max_length=1000)
    https_proxy: str = Field(default="", max_length=1000)
    no_proxy: str = Field(default="", max_length=2000)

    @model_validator(mode="after")
    def validate_pairs(self) -> RuntimeSpec:
        if self.image_mode == "build-from-source" and not self.build_source_url:
            raise ValueError("build_source_url is required when building an image")
        if self.image_mode == "build-from-source" and not self.build_image_name:
            raise ValueError("build_image_name is required when building an image")
        return self


class CustomParameter(BaseModel):
    target: Literal["prefill", "decode", "both"] = "both"
    kind: Literal["argument", "environment"]
    name: str = Field(pattern=r"^[A-Za-z_][A-Za-z0-9_-]*$", max_length=100)
    value: str = Field(max_length=1000)


class BenchmarkSpec(BaseModel):
    harness: str = Field(default="inference-perf", pattern=r"^[a-z0-9][a-z0-9-]*$")
    workload: str = Field(default="sanity_random.yaml", pattern=r"^[A-Za-z0-9._-]+$")
    parallelism: int = Field(default=1, ge=1, le=32)
    wait_timeout_seconds: int = Field(default=7200, ge=1, le=14400)


class WorkloadSpec(BaseModel):
    id: str = Field(min_length=1, max_length=100, pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]*$")
    guide: str = Field(min_length=1, max_length=200)
    guide_variant: str = Field(default="", max_length=200)
    model: str = Field(min_length=1, max_length=300)
    mount_path: str = Field(default="", max_length=1000)
    replicas: int = Field(default=1, ge=1, le=32)
    tensor_parallel_size: int = Field(default=1, ge=1, le=16)
    prefill_replicas: int | None = Field(default=None, ge=1, le=32)
    prefill_tensor_parallel_size: int | None = Field(default=None, ge=1, le=16)
    decode_replicas: int | None = Field(default=None, ge=1, le=32)
    decode_tensor_parallel_size: int | None = Field(default=None, ge=1, le=16)
    custom_parameters: list[CustomParameter] = Field(default_factory=list, max_length=100)
    benchmark: BenchmarkSpec = Field(default_factory=BenchmarkSpec)
    include_baseline: bool = True

    @model_validator(mode="after")
    def validate_pd(self) -> WorkloadSpec:
        if self.mount_path and (not self.mount_path.startswith("/") or "\n" in self.mount_path or "\r" in self.mount_path):
            raise ValueError("mount_path must be an absolute host path")
        if self.guide == "pd-disaggregation" and any(value is None for value in (
            self.prefill_replicas, self.prefill_tensor_parallel_size,
            self.decode_replicas, self.decode_tensor_parallel_size,
        )):
            raise ValueError("pd-disaggregation requires prefill and decode TP/replica values")
        return self


class EvaluationCreateRequest(BaseModel):
    name: str = Field(default="Evaluation", min_length=1, max_length=200)
    cluster_session_id: str = Field(min_length=36, max_length=36)
    source: SourceSpec
    runtime: RuntimeSpec = Field(default_factory=RuntimeSpec)
    workloads: list[WorkloadSpec] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def unique_workload_ids(self) -> EvaluationCreateRequest:
        ids = [workload.id for workload in self.workloads]
        if len(ids) != len(set(ids)):
            raise ValueError("workload ids must be unique")
        return self