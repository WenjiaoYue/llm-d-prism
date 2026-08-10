"""Evaluate factory and execution boundary shared by Benchmark and Suite routes.

The eventual worker delegates each RunCase to the existing OptimalBench benchmark
executor. Keeping that call behind this service prevents the API layer from
owning suite execution semantics.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from llm_d_bench.core.run_models import (
    Run,
    RunGuide,
    RunType,
    create_shared_workloads,
    expand_run_cases,
    stable_hash,
)
from llm_d_bench.core.run_store import JsonRunStore

DEFAULT_EVALUATE_WORKLOAD = {
    "workload_id": "default-workload",
    "version": "v1",
    "avg_input_tokens": 1024,
    "avg_output_tokens": 256,
    "qps": 1,
}


class EvaluateValidationError(ValueError):
    """Raised when shared Evaluate inputs cannot produce comparable cases."""


@dataclass(frozen=True)
class EvaluatePreview:
    matrix: list[dict[str, Any]]
    case_count: int
    estimated_duration_seconds: int
    estimated_resources: dict[str, Any]
    budget_warnings: list[str]
    can_create: bool

    def as_dict(self) -> dict[str, Any]:
        return {
            "matrix": self.matrix,
            "case_count": self.case_count,
            "estimated_duration_seconds": self.estimated_duration_seconds,
            "estimated_resources": self.estimated_resources,
            "budget_warnings": self.budget_warnings,
            "can_create": self.can_create,
        }


class EvaluateService:
    """Creates comparable Guide x shared Workload runs.

    This is the single factory used by the Evaluate API and migration adapters.
    """

    def preview(
        self,
        *,
        guides: list[dict[str, Any]],
        workloads: list[dict[str, Any]] | None,
    ) -> EvaluatePreview:
        guide_models = self._normalize_guides(guides)
        workload_models = self._normalize_workloads(workloads)
        matrix: list[dict[str, Any]] = []
        incompatible: list[str] = []

        for guide in guide_models:
            supported = guide.deployment_config.get("supported_workload_ids")
            for workload in workload_models:
                compatible = not supported or workload.workload_id in supported
                reason = None
                if not compatible:
                    reason = f"guide '{guide.guide_ref}' does not support workload '{workload.workload_id}'"
                    incompatible.append(reason)
                matrix.append(
                    {
                        "guide_id": guide.id,
                        "guide_ref": guide.guide_ref,
                        "workload_id": workload.workload_id,
                        "workload_ordinal": workload.workload_ordinal,
                        "workload_snapshot_hash": workload.workload_snapshot_hash,
                        "compatible": compatible,
                        "reason": reason,
                    }
                )

        case_duration_seconds = [int(item.workload_snapshot.get("duration_seconds") or 300) for item in workload_models]
        duration = sum(case_duration_seconds) * len(guide_models)
        warnings = []
        if duration > 3_600:
            warnings.append("estimated execution duration exceeds one hour")
        if incompatible:
            warnings.append("one or more guide and workload combinations are incompatible")

        return EvaluatePreview(
            matrix=matrix,
            case_count=len(matrix),
            estimated_duration_seconds=duration,
            estimated_resources={
                "case_count": len(matrix),
                "maximum_parallel_cases": 1,
                "execution_model": "sequential_per_run",
            },
            budget_warnings=warnings,
            can_create=not incompatible,
        )

    def create_run(
        self,
        *,
        store: JsonRunStore,
        name: str,
        guides: list[dict[str, Any]],
        workloads: list[dict[str, Any]] | None,
        cluster_id: str = "default-cluster",
        provenance: dict[str, Any] | None = None,
        created_by: str = "api",
        run_type: RunType = RunType.SUITE,
    ) -> Run:
        preview = self.preview(guides=guides, workloads=workloads)
        if not preview.can_create:
            rejected = [item["reason"] for item in preview.matrix if not item["compatible"]]
            raise EvaluateValidationError("; ".join(rejected))
        guide_models = self._normalize_guides(guides)
        workload_models = self._normalize_workloads(workloads)
        input_spec = {
            "name": name,
            "guides": [guide.model_dump(mode="json") for guide in guide_models],
            "workloads": [workload.model_dump(mode="json") for workload in workload_models],
        }
        run = Run(
            type=run_type,
            cluster_id=cluster_id,
            input_spec=input_spec,
            input_hash=stable_hash(input_spec),
            provenance={**(provenance or {}), "evaluate_preview": preview.as_dict()},
            guides=guide_models,
            workloads=workload_models,
            created_by=created_by,
        )
        run.cases = expand_run_cases(run.id, run.guides, run.workloads)
        store.create_run(run)
        return run

    @staticmethod
    def results_view(run: Run) -> dict[str, Any]:
        """Project persisted RunCases into a stable comparison matrix.

        Each original Guide x Workload cell selects the latest retry attempt.
        A failed or pending cell deliberately has no result rather than a
        synthetic metric value.
        """
        guides = {guide.id: guide for guide in run.guides}
        results = {result.run_case_id: result for result in run.results}
        cases_by_root: dict[str, list[Any]] = {}
        for case in run.cases:
            root_id = case.parent_case_id or case.id
            cases_by_root.setdefault(root_id, []).append(case)

        matrix: list[dict[str, Any]] = []
        original_cases = [case for case in run.cases if case.parent_case_id is None]
        for workload in run.workloads:
            cells: list[dict[str, Any]] = []
            for original_case in original_cases:
                if original_case.workload_id != workload.workload_id:
                    continue
                attempts = cases_by_root[original_case.id]
                effective_case = max(attempts, key=lambda item: item.attempt)
                guide = guides[effective_case.guide_id]
                result = results.get(effective_case.id)
                cells.append(
                    {
                        "guide_id": guide.id,
                        "guide_ref": guide.guide_ref,
                        "guide_variant": guide.guide_variant,
                        "case_id": effective_case.id,
                        "parent_case_id": effective_case.parent_case_id,
                        "attempt": effective_case.attempt,
                        "status": effective_case.status,
                        "started_at": effective_case.started_at,
                        "finished_at": effective_case.finished_at,
                        "input_hash": effective_case.input_hash,
                        "workload_snapshot": effective_case.workload_snapshot,
                        "workload_snapshot_hash": effective_case.workload_snapshot_hash,
                        "sla_snapshot": effective_case.sla_snapshot,
                        "guide_deployment_config": guide.deployment_config,
                        "retry_lineage": [
                            {
                                "case_id": attempt.id,
                                "attempt": attempt.attempt,
                                "status": attempt.status,
                                "failure": attempt.failure.model_dump(mode="json") if attempt.failure else None,
                            }
                            for attempt in sorted(attempts, key=lambda item: item.attempt)
                        ],
                        "result": result.model_dump(mode="json") if result else None,
                        "failure": effective_case.failure.model_dump(mode="json") if effective_case.failure else None,
                    }
                )
            matrix.append(
                {
                    "workload_id": workload.workload_id,
                    "workload_ordinal": workload.workload_ordinal,
                    "workload_snapshot_hash": workload.workload_snapshot_hash,
                    "cells": cells,
                }
            )

        guide_comparison: dict[str, dict[str, Any]] = {}
        workload_breakdown: dict[str, dict[str, Any]] = {}
        for row in matrix:
            workload_summary = workload_breakdown.setdefault(
                row["workload_id"], {"workload_id": row["workload_id"], "succeeded_cases": 0, "failed_cases": 0}
            )
            for cell in row["cells"]:
                guide_summary = guide_comparison.setdefault(
                    cell["guide_ref"],
                    {"guide_ref": cell["guide_ref"], "succeeded_cases": 0, "failed_cases": 0, "throughput_rps": []},
                )
                if cell["result"]:
                    throughput = cell["result"]["metrics"].get("throughput_rps")
                    if isinstance(throughput, (int, float)):
                        guide_summary["throughput_rps"].append(throughput)
                    guide_summary["succeeded_cases"] += 1
                    workload_summary["succeeded_cases"] += 1
                elif cell["status"].value == "failed":
                    guide_summary["failed_cases"] += 1
                    workload_summary["failed_cases"] += 1

        comparison = [
            {
                **{key: value for key, value in item.items() if key != "throughput_rps"},
                "average_throughput_rps": (
                    sum(item["throughput_rps"]) / len(item["throughput_rps"]) if item["throughput_rps"] else None
                ),
            }
            for item in guide_comparison.values()
        ]
        return {
            "run_id": run.id,
            "run_status": run.status,
            "guides": [guide.model_dump(mode="json") for guide in run.guides],
            "workloads": [workload.model_dump(mode="json") for workload in run.workloads],
            "matrix": matrix,
            "guide_comparison": comparison,
            "workload_breakdown": list(workload_breakdown.values()),
        }

    @staticmethod
    def _normalize_guides(guides: list[dict[str, Any]]) -> list[RunGuide]:
        if not guides:
            raise EvaluateValidationError("guides must contain at least one item")
        normalized = []
        for guide in guides:
            if "workloads" in guide:
                raise EvaluateValidationError("GuideSpec cannot define private workloads")
            normalized.append(RunGuide.model_validate(guide))
        return normalized

    @staticmethod
    def _normalize_workloads(workloads: list[dict[str, Any]] | None):
        if workloads == []:
            raise EvaluateValidationError("workloads must contain at least one item")
        return create_shared_workloads(workloads or [DEFAULT_EVALUATE_WORKLOAD])

    async def execute_case(self, run: Run, case_id: str) -> None:
        """Worker integration point for the extracted OptimalBench suite executor.

        The worker will supply deployment config, workload snapshot and task
        context to the existing `_run_benchmark_suite_core` behavior here.
        """
        del run, case_id
        raise NotImplementedError("Benchmark worker integration is not configured")
