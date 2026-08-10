"""PD search request models owned by the sandbox control plane."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field


class PDSearchRequest(BaseModel):
    """Create a PD search Run using optional AIC-provided seed candidates."""

    model_name: str
    gpu_type: str | None = None
    cluster_id: str = "default-cluster"
    total_gpus: int = Field(default=2, ge=1)
    workload: dict[str, Any] = Field(default_factory=dict)
    constraints: dict[str, Any] = Field(default_factory=dict)
    metadata: dict[str, Any] = Field(default_factory=dict)
    aic_candidates: list[dict[str, Any]] = Field(default_factory=list)
    aic_expand_neighbors: bool = False
    aic_system_name: str | None = None
    aic_model_path: str | None = None
    aic_backend_name: str = "vllm"
    aic_backend_version: str | None = None
    aic_isl: int = Field(default=1024, ge=1)
    aic_osl: int = Field(default=256, ge=1)
    aic_prefix: int = Field(default=0, ge=0)
    aic_cli_top_n: int = Field(default=5, ge=1)
    aic_cli_timeout_seconds: int = Field(default=120, ge=1, le=3600)