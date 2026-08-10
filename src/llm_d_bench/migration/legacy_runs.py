"""Adapters between legacy task payloads and unified Run entities."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Dict, List
from uuid import uuid4

from llm_d_bench.core.run_models import (
    Run,
    RunGuide,
    RunType,
    RunStatus,
    create_shared_workloads,
    expand_run_cases,
    stable_hash,
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _normalize_guides(payload: Dict[str, Any]) -> List[RunGuide]:
    guides = payload.get("guides") or []
    if not guides:
        guides = [
            {
                "guide_ref": payload.get("guide_ref") or payload.get("guide") or "legacy-guide",
                "guide_variant": payload.get("guide_variant") or "default",
                "model_id": payload.get("model_id") or payload.get("model_name"),
            }
        ]
    return [RunGuide.model_validate(item) for item in guides]


def _normalize_workloads(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    workloads = payload.get("workloads") or payload.get("scenarios")
    if workloads:
        return list(workloads)
    return [
        {
            "workload_id": payload.get("workload_id") or "default-workload",
            "version": "v1",
            "avg_input_tokens": payload.get("avg_input_tokens", 1024),
            "avg_output_tokens": payload.get("avg_output_tokens", 256),
            "qps": payload.get("qps", 1),
            "sla": payload.get("sla") or {},
        }
    ]


def build_run_from_legacy_payload(
    *,
    run_type: RunType,
    payload: Dict[str, Any],
    created_by: str = "legacy-adapter",
) -> Run:
    guides = _normalize_guides(payload)
    workloads = create_shared_workloads(_normalize_workloads(payload))
    input_spec = {
        "run_type": run_type.value,
        "guides": [guide.model_dump(mode="json") for guide in guides],
        "workloads": [workload.model_dump(mode="json") for workload in workloads],
        "raw": payload,
    }
    run = Run(
        type=run_type,
        status=RunStatus.DRAFT,
        cluster_id=str(payload.get("cluster_id") or "default-cluster"),
        input_spec=input_spec,
        input_hash=stable_hash(input_spec),
        provenance={
            "source_system": "legacy",
            "source_payload_hash": stable_hash(payload),
            "created_at": _now(),
        },
        guides=guides,
        workloads=workloads,
        created_by=created_by,
    )
    run.cases = expand_run_cases(run.id, run.guides, run.workloads)
    return run


def build_legacy_task_response(*, run: Run, task_type: str) -> Dict[str, Any]:
    task_id = f"legacy-{task_type}-{uuid4().hex[:12]}"
    return {
        "task_id": task_id,
        "status": "accepted",
        "task_type": task_type,
        "run_id": run.id,
        "run_status": run.status.value,
        "created_at": _now(),
        "run_case_count": len(run.cases),
    }
