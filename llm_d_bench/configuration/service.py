# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""Configuration resolve, render, and persistence operations."""

import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import yaml

from llm_d_bench.cluster import require_active_session
from llm_d_bench.deploy.contracts import DeployableConfiguration
from llm_d_bench.utils.artifacts import (
    configuration_checksum,
    deployment_manifest,
    text_checksum,
    validate_configuration_cluster_binding,
)

from .capability import check_capability
from .errors import ConfigurationPersistenceError
from .models import (
    ConfigurationFile,
    ConfigurationArtifactRecord,
    RenderRequest,
    RenderResponse,
    ResolveRequest,
    ResolveResponse,
    ResolveResult,
    SaveRequest,
    SaveResponse,
    ValidationResult,
)
from .normalizers import normalize_configuration
from .validators import validate_candidate

CONFIGURATION_OUTPUT_DIR = Path(
    os.getenv("CONFIGURATION_OUTPUT_DIR", str(Path.home() / ".cache" / "llm-d-bench" / "configurations"))
).resolve()
CONFIGURATION_ARTIFACT_DIR = Path(
    os.getenv("CONFIGURATION_ARTIFACT_DIR", str(CONFIGURATION_OUTPUT_DIR / ".artifacts"))
).resolve()


async def resolve_configurations(request: ResolveRequest) -> ResolveResponse:
    results: list[ResolveResult] = []
    for source_configuration in request.configurations:
        try:
            candidate = normalize_configuration(request.candidate_source, source_configuration, request.target)
            supported, reason, capability_warnings = await check_capability(candidate)
            validation = validate_candidate(candidate, capability_warnings)
            if not supported:
                validation = ValidationResult(
                    status="invalid",
                    errors=[reason or "Model and hardware combination is unsupported", *validation.errors],
                    warnings=validation.warnings,
                )
        except ValueError as error:
            # Return one result per selected file so the UI can identify exactly which edit failed.
            fallback_payload: dict[str, Any] = {
                "type": {
                    "baseline_search": "baseline",
                    "pd_search": "pd",
                    "epd_search": "epd",
                    "tiered_cache_search": "tiered_cache",
                }.get(request.candidate_source.name, "baseline"),
                "candidate_source": request.candidate_source,
                "target": request.target.model_dump(exclude_none=True),
            }
            candidate = normalize_configuration(
                request.candidate_source,
                source_configuration.model_copy(update={"payload": fallback_payload}),
                request.target,
            )
            validation = ValidationResult(status="invalid", errors=[str(error)], warnings=[])
        results.append(
            ResolveResult(
                configuration_id=source_configuration.configuration_id,
                candidate_config=candidate,
                validation=validation,
            )
        )
    return ResolveResponse(results=results)


def _component_content(component: dict[str, Any] | None) -> dict[str, Any] | None:
    if not component or (
        component.get("tensor_parallel_size") is None and component.get("replicas") is None
    ):
        return None
    replicas = component.get("replicas")
    tensor_parallel_size = component.get("tensor_parallel_size")
    if replicas is None or tensor_parallel_size is None:
        raise ValueError("component replicas and tensor_parallel_size must both be explicit")
    content = {"replicaCount": replicas, "tensorParallelSize": tensor_parallel_size}
    if component.get("batch_size") is not None:
        content["batchSize"] = component["batch_size"]
    if component.get("max_model_len") is not None:
        content["maxModelLen"] = component["max_model_len"]
    if component.get("max_num_seqs") is not None:
        content["maxNumSeqs"] = component["max_num_seqs"]
    return content


def render_configuration(request: RenderRequest) -> RenderResponse:
    candidate = request.candidate_config
    session = require_active_session(request.render.cluster_ref.session_id)
    if session.server_id != request.render.cluster_ref.id:
        raise ValueError("cluster_ref.id does not match the active cluster session")
    serving = candidate.serving or {}
    content: dict[str, Any] = {
        "deploymentType": candidate.type,
        "model": {
            "name": candidate.target.get("model"),
            "maxModelLen": serving.get("max_model_len"),
        },
    }
    component_map = {
        "serving": candidate.serving,
        "encode": candidate.encode,
        "prefill": candidate.prefill,
        "decode": candidate.decode,
    }
    for name, component in component_map.items():
        rendered = _component_content(component)
        if rendered:
            content[name] = rendered
    if candidate.cache:
        content["cache"] = candidate.cache
    if candidate.resources:
        content["resources"] = candidate.resources
    if candidate.network:
        content["network"] = candidate.network
    if candidate.runtime:
        content["runtime"] = candidate.runtime
    custom_parameters = getattr(candidate, "custom_parameters", None)
    if isinstance(custom_parameters, list):
        content["customParameters"] = custom_parameters
    guide_variant = getattr(candidate, "guide_variant", None)
    if isinstance(guide_variant, str) and guide_variant:
        content["guideVariant"] = guide_variant
    rendered_manifest = request.render.rendered_manifest
    content["officialGuide"] = {
        "source": request.render.guide_source.model_dump(mode="json", by_alias=True),
        "renderedManifest": rendered_manifest,
        "manifestChecksum": text_checksum(rendered_manifest),
        "cluster": request.render.cluster_ref.model_dump(mode="json"),
        "deployment": request.render.deployment.model_dump(mode="json", by_alias=True),
        "modelSecret": request.render.model_secret.model_dump(mode="json", by_alias=True),
    }
    content["model"] = {key: value for key, value in content["model"].items() if value is not None}

    provenance = {
        "candidate_source": candidate.candidate_source.model_dump(mode="json"),
        "guide_ref": request.render.guide_ref,
        "template_ref": request.render.template_ref,
        "guide_source": request.render.guide_source.model_dump(mode="json", by_alias=True),
        "cluster_ref": request.render.cluster_ref.model_dump(mode="json"),
        "manifest_checksum": content["officialGuide"]["manifestChecksum"],
        "renderer_version": "1.0",
    }
    if request.render.deployment_name:
        provenance["deployment_name"] = request.render.deployment_name
    return RenderResponse(
        deployable_configuration=DeployableConfiguration(
            type=candidate.type,
            format=request.render.format,
            content=content,
            provider_ref=request.render.guide_ref,
            checksum=configuration_checksum(content),
            provenance=provenance,
        ),
        metadata=provenance,
    )


def _safe_file_name(requested: str | None, config_type: str, file_format: str) -> str:
    extension = ".yaml" if file_format in {"helm", "kustomize", "manifest"} else ".json"
    candidate = Path(requested or f"{config_type}-configuration{extension}").name
    candidate = re.sub(r"[^A-Za-z0-9_.-]+", "-", candidate).strip(".-")
    if not candidate:
        candidate = f"{config_type}-configuration{extension}"
    if not Path(candidate).suffix:
        candidate += extension
    return candidate


def save_configuration(request: SaveRequest) -> SaveResponse:
    deployable = request.deployable_configuration
    if deployable.checksum != configuration_checksum(deployable.content):
        raise ValueError("deployable configuration checksum does not match content")
    session = require_active_session(deployable.provenance.get("cluster_ref", {}).get("session_id"))
    validate_configuration_cluster_binding(deployable, session)
    manifest, manifest_checksum, _deployment = deployment_manifest(deployable)
    file_name = _safe_file_name(request.file.name, deployable.type, deployable.format)
    try:
        CONFIGURATION_OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        output_path = (CONFIGURATION_OUTPUT_DIR / file_name).resolve()
        if output_path.parent != CONFIGURATION_OUTPUT_DIR:
            raise ValueError("Configuration path must remain inside the output directory")

        serialized = manifest.encode()
        output_path.write_bytes(serialized)
    except OSError as error:
        raise ConfigurationPersistenceError(f"Unable to save configuration: {error}") from error
    digest = manifest_checksum.removeprefix("sha256:")
    configuration_file = ConfigurationFile(
            type=deployable.type,
            file_name=file_name,
            format=deployable.format,
            path=f"/configs/{file_name}",
            size=len(serialized),
            sha256=digest,
        )
    artifact = ConfigurationArtifactRecord(
        artifact_id=str(uuid4()),
        deployable_configuration=deployable,
        configuration_file=configuration_file,
        created_at=datetime.now(timezone.utc),
    )
    CONFIGURATION_ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    artifact_path = CONFIGURATION_ARTIFACT_DIR / f"{artifact.artifact_id}.json"
    temporary = artifact_path.with_suffix(".tmp")
    temporary.write_text(artifact.model_dump_json(indent=2), encoding="utf-8")
    os.replace(temporary, artifact_path)
    return SaveResponse(configuration_file=configuration_file, artifact=artifact)


def get_configuration_artifact(artifact_id: str) -> ConfigurationArtifactRecord | None:
    try:
        normalized = str(UUID(artifact_id))
    except (TypeError, ValueError, AttributeError):
        return None
    path = (CONFIGURATION_ARTIFACT_DIR / f"{normalized}.json").resolve()
    if path.parent != CONFIGURATION_ARTIFACT_DIR or not path.is_file():
        return None
    return ConfigurationArtifactRecord.model_validate_json(path.read_text(encoding="utf-8"))


def list_configuration_artifacts() -> list[ConfigurationArtifactRecord]:
    if not CONFIGURATION_ARTIFACT_DIR.is_dir():
        return []
    artifacts = []
    for path in CONFIGURATION_ARTIFACT_DIR.glob("*.json"):
        try:
            artifacts.append(ConfigurationArtifactRecord.model_validate_json(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            continue
    return sorted(artifacts, key=lambda item: item.created_at, reverse=True)


def delete_configuration_artifact(artifact_id: str) -> bool:
    """Delete one saved artifact record and its generated manifest.

    Evaluation workflow cases embed an immutable copy of the deployable configuration, so
    deleting this catalog entry does not invalidate historical benchmark evidence.
    """
    artifact = get_configuration_artifact(artifact_id)
    if artifact is None:
        return False
    normalized = str(UUID(artifact_id))
    artifact_path = (CONFIGURATION_ARTIFACT_DIR / f"{normalized}.json").resolve()
    manifest_path = (CONFIGURATION_OUTPUT_DIR / artifact.configuration_file.file_name).resolve()
    if artifact_path.parent != CONFIGURATION_ARTIFACT_DIR:
        raise ValueError("Configuration artifact path must remain inside the artifact directory")
    if manifest_path.parent != CONFIGURATION_OUTPUT_DIR:
        raise ValueError("Configuration manifest path must remain inside the output directory")
    artifact_path.unlink(missing_ok=True)
    manifest_path.unlink(missing_ok=True)
    return True
