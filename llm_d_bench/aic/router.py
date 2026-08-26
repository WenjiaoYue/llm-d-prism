# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""Local HTTP API backed by the pip-installed AIConfigurator nightly SDK."""

from typing import Any

from fastapi import APIRouter, HTTPException

from .models import AICExperimentRequest, AICRequest
from .service import AICError, check_support, estimate, experiments, search

router = APIRouter(prefix="/api/v1/aic", tags=["aic"])


def _bad_request(error: AICError) -> HTTPException:
    return HTTPException(status_code=400, detail=str(error))


@router.post("/support")
async def support_endpoint(request: AICRequest):
    try:
        return await check_support(request)
    except AICError as error:
        raise _bad_request(error) from error


@router.post("/search")
async def search_endpoint(request: AICRequest):
    try:
        return await search(request)
    except AICError as error:
        raise _bad_request(error) from error


@router.post("/experiments")
async def experiments_endpoint(request: AICExperimentRequest):
    try:
        return await experiments(request)
    except AICError as error:
        raise _bad_request(error) from error


@router.post("/estimate")
async def estimate_endpoint(payload: dict[str, Any]):
    try:
        return await estimate(payload)
    except AICError as error:
        raise _bad_request(error) from error
