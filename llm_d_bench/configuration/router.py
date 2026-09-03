# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""FastAPI routes for Prism configuration processing."""

import logging
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from llm_d_bench.deploy.capabilities import deployment_capabilities

from .errors import ConfigurationError
from .models import ConfigurationArtifactRecord, RenderRequest, RenderResponse, ResolveRequest, ResolveResponse, SaveRequest, SaveResponse
from .service import delete_configuration_artifact, get_configuration_artifact, list_configuration_artifacts, render_configuration, resolve_configurations, save_configuration

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/configurations", tags=["configuration"])


@router.get("/capabilities")
async def capabilities() -> dict:
    return {"schema_version": "deployment-capabilities.v1", "providers": deployment_capabilities()}


@router.post("/resolve", response_model=ResolveResponse)
async def resolve(request: ResolveRequest) -> ResolveResponse:
    try:
        return await resolve_configurations(request)
    except ConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to resolve configurations")
        raise HTTPException(status_code=500, detail="Unable to resolve configurations") from error


@router.post("/render", response_model=RenderResponse)
async def render(request: RenderRequest) -> RenderResponse:
    try:
        return render_configuration(request)
    except ConfigurationError as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to render configuration")
        raise HTTPException(status_code=500, detail="Unable to render configuration") from error


@router.post("/save", response_model=SaveResponse)
async def save(request: SaveRequest) -> SaveResponse:
    try:
        return save_configuration(request)
    except (ConfigurationError, OSError, ValueError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    except Exception as error:
        logger.exception("Unable to save configuration")
        raise HTTPException(status_code=500, detail="Unable to save configuration") from error


@router.get("/artifacts", response_model=list[ConfigurationArtifactRecord])
async def list_artifacts() -> list[ConfigurationArtifactRecord]:
    return list_configuration_artifacts()


@router.get("/artifacts/{artifact_id}", response_model=ConfigurationArtifactRecord)
async def get_artifact(artifact_id: str) -> ConfigurationArtifactRecord:
    artifact = get_configuration_artifact(artifact_id)
    if artifact is None:
        raise HTTPException(status_code=404, detail="configuration artifact not found")
    return artifact


@router.get("/artifacts/{artifact_id}/manifest")
async def download_artifact_manifest(artifact_id: str) -> FileResponse:
    artifact = get_configuration_artifact(artifact_id)
    if artifact is None:
        raise HTTPException(status_code=404, detail="configuration artifact not found")
    from .service import CONFIGURATION_OUTPUT_DIR

    path = (CONFIGURATION_OUTPUT_DIR / artifact.configuration_file.file_name).resolve()
    if path.parent != CONFIGURATION_OUTPUT_DIR or not path.is_file():
        raise HTTPException(status_code=404, detail="configuration manifest file not found")
    return FileResponse(
        Path(path),
        media_type="application/yaml",
        filename=artifact.configuration_file.file_name,
    )


@router.delete("/artifacts/{artifact_id}", status_code=204)
async def delete_artifact(artifact_id: str) -> None:
    try:
        deleted = delete_configuration_artifact(artifact_id)
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=400, detail=str(error)) from error
    if not deleted:
        raise HTTPException(status_code=404, detail="configuration artifact not found")
