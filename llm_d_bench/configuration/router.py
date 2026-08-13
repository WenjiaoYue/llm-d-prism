# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""FastAPI routes for Prism configuration processing."""

import logging

from fastapi import APIRouter, HTTPException

from .errors import ConfigurationError
from .models import RenderRequest, RenderResponse, ResolveRequest, ResolveResponse, SaveRequest, SaveResponse
from .service import render_configuration, resolve_configurations, save_configuration

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/configurations", tags=["configuration"])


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
