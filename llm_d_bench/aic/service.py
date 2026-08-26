# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0

"""In-process adapter around the pip-installed AIConfigurator nightly SDK."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import yaml

from .models import (
    AICExperimentRequest,
    AICExperimentResponse,
    AICRequest,
    AICSearchResponse,
    AICSupportResponse,
)


class AICError(RuntimeError):
    """A user-visible AIConfigurator integration failure."""


def _cli():
    try:
        from aiconfigurator.cli import cli_default, cli_exp, cli_support
    except ImportError as error:
        raise AICError(
            "AIConfigurator nightly is not installed; install aiconfigurator==0.11.0.dev20260728"
        ) from error
    return cli_default, cli_exp, cli_support


def _plain(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, dict):
        return {str(key): _plain(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(item) for item in value]
    if hasattr(value, "item"):
        value = value.item()
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        return None
    return value


def _support_flags(result: Any) -> tuple[bool, bool]:
    agg = getattr(result, "agg_supported", None)
    disagg = getattr(result, "disagg_supported", None)
    if agg is not None or disagg is not None:
        return bool(agg), bool(disagg)
    if isinstance(result, tuple) and len(result) >= 2:
        return bool(result[0]), bool(result[1])
    raise AICError("AIConfigurator returned an unsupported capability result")


def check_support_sync(request: AICRequest) -> AICSupportResponse:
    _cli_default, _cli_exp, cli_support = _cli()
    try:
        result = cli_support(
            model_path=request.model_name,
            system=request.aic_system_name,
            backend=request.aic_backend_name.lower(),
        )
        agg_supported, disagg_supported = _support_flags(result)
    except Exception as error:
        raise AICError(str(error)) from error
    supported = agg_supported or disagg_supported
    return AICSupportResponse(
        supported=supported,
        agg_supported=agg_supported,
        disagg_supported=disagg_supported,
        reason=None if supported else (
            f"{request.model_name} is not supported on {request.aic_system_name} "
            f"with {request.aic_backend_name}"
        ),
        constraints={"gpu_count": request.gpu_count},
    )


async def check_support(request: AICRequest) -> AICSupportResponse:
    return await asyncio.to_thread(check_support_sync, request)


def _candidate(mode: str, row: dict[str, Any]) -> dict[str, Any]:
    if mode == "agg":
        tp = int(row.get("tp") or 1)
        replicas = max(1, int(row.get("num_total_gpus") or tp) // max(tp, 1))
        return {
            "mode": "agg",
            "tp": tp,
            "replicas": replicas,
            "num_total_gpus": int(row.get("num_total_gpus") or tp * replicas),
            "ttft_ms": row.get("ttft"),
            "tpot_ms": row.get("tpot"),
            "throughput_tokens_per_sec": row.get("tokens/s"),
        }
    prefill_tp = int(row.get("(p)tp") or 1)
    decode_tp = int(row.get("(d)tp") or 1)
    return {
        "mode": "disagg",
        "prefill_tp": prefill_tp,
        "prefill_replicas": int(row.get("(p)workers") or 1),
        "decode_tp": decode_tp,
        "decode_replicas": int(row.get("(d)workers") or 1),
        "num_total_gpus": int(row.get("num_total_gpus") or 1),
        "ttft_ms": row.get("ttft"),
        "tpot_ms": row.get("tpot"),
        "throughput_tokens_per_sec": row.get("tokens/s"),
    }


def _result_candidates(result: Any, limit: int) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    for mode, frame in result.best_configs.items():
        normalized_mode = "agg" if mode == "agg" else "disagg"
        records = frame.head(limit).to_dict(orient="records")
        candidates.extend(_plain(_candidate(normalized_mode, row)) for row in records)
    return candidates


def search_sync(request: AICRequest) -> AICSearchResponse:
    cli_default, _cli_exp, _cli_support = _cli()
    kwargs: dict[str, Any] = {
        "model_path": request.model_name,
        "total_gpus": request.gpu_count,
        "system": request.aic_system_name,
        "backend": request.aic_backend_name.lower(),
        "database_mode": request.aic_database_mode.upper(),
        "isl": request.mean_input_tokens,
        "osl": request.mean_output_tokens,
        "top_n": request.max_candidates,
    }
    if request.ttft_target_ms is not None:
        kwargs["ttft"] = request.ttft_target_ms
    if request.tpot_target_ms is not None:
        kwargs["tpot"] = request.tpot_target_ms
    try:
        result = cli_default(**kwargs)
    except Exception as error:
        raise AICError(str(error)) from error
    return AICSearchResponse(
        configs=_result_candidates(result, request.max_candidates),
        chosen_mode=result.chosen_exp,
    )


async def search(request: AICRequest) -> AICSearchResponse:
    return await asyncio.to_thread(search_sync, request)


def experiments_sync(request: AICExperimentRequest) -> AICExperimentResponse:
    _cli_default, cli_exp, _cli_support = _cli()
    try:
        parsed = yaml.safe_load(request.yaml_text)
        if not isinstance(parsed, dict):
            raise AICError("AIConfigurator experiment YAML must contain an object")
        result = cli_exp(config=parsed, top_n=request.top_n)
    except AICError:
        raise
    except Exception as error:
        raise AICError(str(error)) from error
    experiments: list[dict[str, Any]] = []
    for mode, frame in result.best_configs.items():
        for index, row in enumerate(frame.to_dict(orient="records")):
            item = _candidate("agg" if mode == "agg" else "disagg", row)
            item.update({"name": f"{mode}-{index + 1}", "is_chosen": mode == result.chosen_exp})
            experiments.append(_plain(item))
    return AICExperimentResponse(experiments=experiments)


async def experiments(request: AICExperimentRequest) -> AICExperimentResponse:
    return await asyncio.to_thread(experiments_sync, request)


def estimate_sync(payload: dict[str, Any]) -> dict[str, Any]:
    """Estimate one explicit topology through AIC's experiment API."""
    mode = str(payload.get("scenario") or "pd_disaggregation")
    is_agg = mode == "inference_scheduling"
    experiment: dict[str, Any] = {
        "serving_mode": "agg" if is_agg else "disagg",
        "isl": int(payload.get("mean_input_tokens") or 1024),
        "osl": int(payload.get("mean_output_tokens") or 256),
        "ttft": payload.get("ttft_target_ms") or 2000,
        "tpot": payload.get("tpot_target_ms") or 30,
        "total_gpus": int(payload.get("gpu_count") or 1),
    }
    model = str(payload.get("model_name") or "")
    system = str(payload.get("aic_system_name") or "b60")
    backend = str(payload.get("aic_backend_name") or "vllm").lower()
    if is_agg:
        experiment.update(
            model_path=model,
            system_name=system,
            backend_name=backend,
            agg_tp_candidates=[int(payload.get("tp") or 1)],
            agg_pp_candidates=[int(payload.get("pp") or 1)],
        )
    else:
        for role in ("prefill", "decode"):
            experiment[f"{role}_model_path"] = model
            experiment[f"{role}_system_name"] = system
            experiment[f"{role}_backend_name"] = backend
            experiment[f"{role}_tp_candidates"] = [int(payload.get(f"{role}_tp") or 1)]
    response = experiments_sync(AICExperimentRequest(yaml_text=yaml.safe_dump({"manual": experiment}), top_n=1))
    if not response.experiments:
        raise AICError("AIConfigurator returned no estimate for the requested topology")
    return response.experiments[0]


async def estimate(payload: dict[str, Any]) -> dict[str, Any]:
    return await asyncio.to_thread(estimate_sync, payload)
