# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""API models for the configuration resolution pipeline."""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from llm_d_bench.deploy.contracts import DeployableConfiguration

CandidateSourceName = Literal[
    "aic",
    "baseline_search",
    "pd_search",
    "epd_search",
    "tiered_cache_search",
    "historical",
    "manual",
]
ConfigurationType = Literal["baseline", "pd", "epd", "tiered_cache"]


class CandidateSource(BaseModel):
    name: CandidateSourceName
    run_id: str | None = None
    result_id: str | None = None


class SourceConfiguration(BaseModel):
    configuration_id: str
    result_id: str | None = None
    input_mode: Literal["source_result", "form", "yaml"] = "source_result"
    payload: dict[str, Any] | str


class ResolveTarget(BaseModel):
    cluster_id: str | None = None


class ResolveRequest(BaseModel):
    candidate_source: CandidateSource
    configurations: list[SourceConfiguration] = Field(min_length=1)
    target: ResolveTarget = Field(default_factory=ResolveTarget)


class ValidationResult(BaseModel):
    status: Literal["valid", "valid_with_warnings", "invalid"]
    errors: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class CandidateConfig(BaseModel):
    model_config = ConfigDict(extra="allow")

    schema_version: str = "1.0"
    type: ConfigurationType
    candidate_source: CandidateSource
    target: dict[str, Any]
    serving: dict[str, Any] | None = None
    encode: dict[str, Any] | None = None
    prefill: dict[str, Any] | None = None
    decode: dict[str, Any] | None = None
    cache: dict[str, Any] | None = None
    resources: dict[str, Any] | None = None
    network: dict[str, Any] | None = None
    performance: dict[str, Any] | None = None
    runtime: dict[str, Any] | None = None


class ResolveResult(BaseModel):
    configuration_id: str
    candidate_config: CandidateConfig
    validation: ValidationResult


class ResolveResponse(BaseModel):
    results: list[ResolveResult]


class RenderOptions(BaseModel):
    format: Literal["helm", "kustomize", "manifest"] = "helm"
    guide_ref: str | None = None
    template_ref: str | None = None
    guide_source: dict[str, Any] | None = None
    rendered_manifest: str | None = None
    cluster_ref: dict[str, Any] | None = None


class RenderRequest(BaseModel):
    candidate_config: CandidateConfig
    render: RenderOptions = Field(default_factory=RenderOptions)


class RenderResponse(BaseModel):
    deployable_configuration: DeployableConfiguration
    metadata: dict[str, Any]


class FileOptions(BaseModel):
    name: str | None = None


class SaveRequest(BaseModel):
    deployable_configuration: DeployableConfiguration
    file: FileOptions = Field(default_factory=FileOptions)


class ConfigurationFile(BaseModel):
    type: ConfigurationType
    file_name: str
    format: str
    path: str
    size: int
    sha256: str


class ConfigurationArtifactRecord(BaseModel):
    artifact_id: str
    schema_version: str = "configuration-artifact.v1"
    revision: int = 1
    status: Literal["published"] = "published"
    deployable_configuration: DeployableConfiguration
    configuration_file: ConfigurationFile
    created_at: datetime


class SaveResponse(BaseModel):
    configuration_file: ConfigurationFile
    artifact: ConfigurationArtifactRecord
