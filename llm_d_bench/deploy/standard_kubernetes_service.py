"""Bounded inputs and configuration generation for Standard Kubernetes services."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from llm_d_bench.deploy.contracts import DeployableConfiguration
from llm_d_bench.deploy.runtime.composition import _model_environment
from llm_d_bench.utils.artifacts import configuration_checksum


class StandardKubernetesServiceRequest(BaseModel):
    """Allowlisted input for a Standard Kubernetes model service."""

    model: str = Field(min_length=1, max_length=300)
    deployment_name: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=1000)
    cluster_session_id: str = Field(min_length=36, max_length=36)
    replicas: int = Field(ge=1, le=32)
    tensor_parallel_size: int = Field(ge=1, le=16)
    storage_type: Literal["local-cache", "pvc", "model-cache"] = "local-cache"
    storage_volume_id: str = Field(default="", max_length=120)
    model_cache_path: str = Field(default_factory=lambda: str(Path.home() / ".cache"), min_length=1, max_length=1024)
    pvc_name: str = Field(default="", max_length=253, pattern=r"^([a-z0-9]([-a-z0-9.]*[a-z0-9])?)?$")
    max_model_len: int = Field(default=4096, ge=256, le=131072)
    gpu_memory_utilization: float = Field(default=0.9, ge=0.5, le=0.98)
    max_num_seqs: int = Field(default=256, ge=1, le=4096)
    max_num_batched_tokens: int = Field(default=8192, ge=256, le=131072)
    enable_prefix_caching: bool = True
    enforce_eager: bool = False
    use_cluster_proxy: bool = True
    http_proxy: str = Field(default="", max_length=1000)
    https_proxy: str = Field(default="", max_length=1000)
    no_proxy: str = Field(default="", max_length=2000)


def build_standard_kubernetes_service_configuration(
    request: StandardKubernetesServiceRequest,
) -> DeployableConfiguration:
    """Build the immutable vLLM configuration currently used by Standard mode."""
    runtime: dict[str, object] = {
        "image": "ghcr.io/llm-d/llm-d-xpu:v0.9.0",
        "imageMode": "pull-existing",
        "modelSource": "auto-cache",
    }
    if request.storage_type == "model-cache":
        if not request.storage_volume_id:
            raise ValueError("storage_volume_id is required when storage_type is model-cache")
        runtime["storageVolumeId"] = request.storage_volume_id
    elif request.storage_type == "local-cache":
        runtime["mountPath"] = request.model_cache_path
    else:
        if not request.pvc_name:
            raise ValueError("pvc_name is required when storage_type is pvc")
        runtime["pvcName"] = request.pvc_name
    if request.use_cluster_proxy:
        proxy_overrides = {
            name: value
            for name, value in (
                ("HTTP_PROXY", request.http_proxy),
                ("HTTPS_PROXY", request.https_proxy),
                ("NO_PROXY", request.no_proxy),
            )
            if value
        }
        runtime["environment"] = _model_environment({**os.environ, **proxy_overrides})
    content = {
        "model": {"name": request.model},
        "decode": {
            "replicaCount": request.replicas,
            "tensorParallelSize": request.tensor_parallel_size,
            "maxModelLen": request.max_model_len,
        },
        "runtime": runtime,
        "customParameters": [
            {"target": "decode", "kind": "argument", "name": "gpu-memory-utilization", "value": str(request.gpu_memory_utilization)},
            {"target": "decode", "kind": "argument", "name": "enable-prefix-caching", "value": str(request.enable_prefix_caching).lower()},
            {"target": "decode", "kind": "argument", "name": "max-num-seqs", "value": str(request.max_num_seqs)},
            {"target": "decode", "kind": "argument", "name": "max-num-batched-tokens", "value": str(request.max_num_batched_tokens)},
        ],
    }
    if request.enforce_eager:
        content["customParameters"].append({
            "target": "decode",
            "kind": "argument",
            "name": "enforce-eager",
            "value": "true",
        })
    return DeployableConfiguration(
        type="baseline",
        format="helm",
        content=content,
        provider_ref="baseline-vllm",
        checksum=configuration_checksum(content),
        provenance={
            "source": "standard-kubernetes-service.v1",
            "deployment_name": request.deployment_name,
            "description": request.description.strip(),
            "storage_type": request.storage_type,
            "namespace_policy": {"prefix": "standard-"},
        },
    )