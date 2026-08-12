# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""AIConfigurator capability check used internally by resolve."""

import os
from typing import Any

import httpx

from .models import CandidateConfig

OPTIMALBENCH_API_URL = os.getenv("OPTIMALBENCH_API_URL", "http://127.0.0.1:8080").rstrip("/")


async def check_capability(candidate: CandidateConfig) -> tuple[bool, str | None, list[str]]:
    """Return support status, failure reason, and non-fatal warnings."""
    model = candidate.target.get("model")
    hardware: dict[str, Any] = candidate.target.get("hardware") or {}
    system_name = hardware.get("aic_system_name") or hardware.get("accelerator_model")
    if not model or not system_name:
        return True, None, ["Capability check skipped because model or accelerator model is missing"]

    accelerator_count = hardware.get("accelerator_count") or hardware.get("gpu_count") or 1
    backend = hardware.get("aic_backend_name") or hardware.get("backend") or "vllm"
    payload = {
        "model_name": model,
        "gpu_count": accelerator_count,
        "aic_system_name": system_name,
        "aic_backend_name": str(backend).lower(),
        "accelerator": hardware.get("accelerator_type", "cuda"),
    }
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            response = await client.post(f"{OPTIMALBENCH_API_URL}/api/predict/support", json=payload)
            response.raise_for_status()
            result = response.json()
    except (httpx.HTTPError, ValueError) as error:
        return False, f"AIConfigurator capability check failed: {error}", []

    if result.get("supported") is False:
        reason = result.get("reason") or f"{model} is not supported on {system_name}"
        return False, str(reason), []
    mode_supported = {
        "baseline": result.get("agg_supported"),
        "pd": result.get("disagg_supported"),
        "epd": result.get("epd_supported", result.get("disagg_supported")),
        "tiered_cache": result.get("agg_supported"),
    }.get(candidate.type)
    if mode_supported is False:
        return False, f"{candidate.type} topology is not supported for {model} on {system_name}", []
    constraints = result.get("constraints")
    warnings = [f"AIConfigurator constraints: {constraints}"] if constraints else []
    return True, None, warnings
