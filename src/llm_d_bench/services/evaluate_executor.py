"""Adapters from unified RunCase inputs to the extracted OptimalBench suite core."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, RunResult, stable_hash
from llm_d_bench.deploy import DeploymentExecution, DeploymentKillRequest, DeploymentStatus
from llm_d_bench.deploy.evaluate_adapter import deployment_create_request_from_run_case
from llm_d_bench.deploy.service import DeploymentCreationCancelled, DeploymentService
from llm_d_bench.services.optimalbench_suite_core import OptimalBenchSuiteCore, SuiteExecutionCancelledError


class RunCaseExecutor(Protocol):
    """Executes one immutable Guide x Workload case outside the HTTP request."""

    async def execute(self, run: Run, case: RunCase) -> RunResult:
        """Return a measured result or raise when the case cannot complete."""


class ScenarioClient(Protocol):
    """Existing benchmark transport used by both Evaluate runtime paths."""

    async def run(self, **kwargs: Any) -> dict[str, Any]: ...


SuiteCore = Callable[[dict[str, Any], list[dict[str, Any]], dict[str, Any]], Awaitable[dict[str, Any]]]


class RunCaseExecutionError(RuntimeError):
    """Execution failure that preserves the diagnostics captured before cleanup."""

    def __init__(self, detail: str, diagnostics_snapshot: dict[str, Any] | None = None) -> None:
        super().__init__(detail)
        self.diagnostics_snapshot = diagnostics_snapshot


class RunCaseExecutionCancelled(RuntimeError):
    """Cancellation outcome that preserves diagnostics captured during teardown."""

    def __init__(self, diagnostics_snapshot: dict[str, Any] | None = None) -> None:
        super().__init__("benchmark case cancelled")
        self.diagnostics_snapshot = diagnostics_snapshot


@dataclass
class OptimalBenchSuiteCoreExecutor:
    """Use the extracted `_run_benchmark_suite_core` behavior for a RunCase.

    The original function deploys a guide configuration, benchmarks its scenario,
    collects the result, and tears the deployment down. A RunCase contains a
    single shared workload, so it is passed as a one-item scenario list.
    """

    suite_core: SuiteCore

    @classmethod
    def from_extracted_core(cls, suite_core: OptimalBenchSuiteCore) -> OptimalBenchSuiteCoreExecutor:
        """Adapt the sandbox-owned suite core to the RunCase executor contract."""
        return cls(suite_core=suite_core.run)

    async def execute(self, run: Run, case: RunCase) -> RunResult:
        guide = next((item for item in run.guides if item.id == case.guide_id), None)
        if guide is None:
            raise ValueError(f"guide not found for case {case.id}")

        config = self._build_config(guide)
        deployment_config_signature = stable_hash(config)
        task_context = self._build_task_context(run, guide, case)
        try:
            execution = await self.suite_core(config, [case.workload_snapshot], task_context)
        except SuiteExecutionCancelledError as error:
            raise RunCaseExecutionCancelled(error.diagnostics_snapshot) from error
        scenario_result = (execution.get("scenario_results") or [{}])[0]
        if execution.get("status") not in {"completed", "partial"} or scenario_result.get("status") == "failed":
            snapshot = execution.get("diagnostics_snapshot")
            raise RunCaseExecutionError(
                scenario_result.get("error") or execution.get("error") or "benchmark execution failed",
                snapshot if isinstance(snapshot, dict) else None,
            )

        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=guide.id,
            workload_id=case.workload_id,
            measurement_kind=scenario_result.get("measurement_kind", "measured"),
            metrics=scenario_result.get("metrics") or {},
            units=self._metric_units(scenario_result.get("metrics") or {}),
            artifact_refs=list(execution.get("artifact_refs") or []),
            deployment_config_signature=deployment_config_signature,
            evidence_refs=self._evidence_refs(execution.get("evidence_refs") or []),
            warnings=list(execution.get("warnings") or []),
            quality={"kubernetes_diagnostics": execution["diagnostics_snapshot"]}
            if isinstance(execution.get("diagnostics_snapshot"), dict)
            else {},
        )

    @staticmethod
    def _build_config(guide: RunGuide) -> dict[str, Any]:
        return {
            **guide.deployment_config,
            "model_id": guide.model_id,
            "guide": guide.guide_ref,
            "guide_variant": guide.guide_variant,
            "config_id": guide.id,
        }

    @staticmethod
    def _build_task_context(run: Run, guide: RunGuide, case: RunCase) -> dict[str, Any]:
        return {
            "run_id": run.id,
            "cluster_id": run.cluster_id,
            "model_name": guide.model_id or case.workload_snapshot.get("model_name", "model"),
            "dataset_ref": case.dataset_ref,
            "sla": case.sla_snapshot,
            **(run.provenance.get("task_context") or {}),
        }

    @staticmethod
    def _metric_units(metrics: dict[str, Any]) -> dict[str, str]:
        return {
            key: "ms" if key.endswith("_ms") else "requests/s" if key.endswith("_rps") else "tokens/s"
            for key in metrics
            if key.endswith(("_ms", "_rps", "_tps"))
        }

    @staticmethod
    def _evidence_refs(references: list[Any]) -> list[dict[str, Any]]:
        return [reference if isinstance(reference, dict) else {"ref": str(reference)} for reference in references]


@dataclass
class DeploymentServiceRunCaseExecutor:
    """Evaluate compatibility executor backed by the deploy command boundary."""

    deployment_service: DeploymentService
    scenario_client: ScenarioClient
    llmdbenchmark_root: str | None = None

    async def execute(self, run: Run, case: RunCase) -> RunResult:
        guide = next((item for item in run.guides if item.id == case.guide_id), None)
        if guide is None:
            raise ValueError(f"guide not found for case {case.id}")

        try:
            deployment = await self.deployment_service.create(
                deployment_create_request_from_run_case(run, guide, case)
            )
        except DeploymentCreationCancelled as error:
            raise RunCaseExecutionCancelled(self._diagnostics_snapshot(error.execution)) from error
        if deployment.status != DeploymentStatus.READY or deployment.endpoint is None:
            raise RunCaseExecutionError(
                self._deployment_failure_detail(deployment),
                self._diagnostics_snapshot(deployment),
            )

        task_context = OptimalBenchSuiteCoreExecutor._build_task_context(run, guide, case)
        warmup_seconds = task_context.get("warmup_seconds", 10) if task_context.get("warmup_enabled", True) else 0
        try:
            scenario_result = await self.scenario_client.run(
                endpoint_url=deployment.endpoint.url,
                model_name=task_context.get("model_name", "model"),
                scenario=case.workload_snapshot,
                task_context=task_context,
                warmup_seconds=warmup_seconds,
                benchmark_tool="llmdbenchmark",
                llmdbenchmark_root=self.llmdbenchmark_root,
                llmdbenchmark_spec=guide.guide_ref,
                benchmark_namespace=deployment.namespace,
            )
        except asyncio.CancelledError:
            cleaned = await self._kill(deployment, "evaluate case cancelled")
            raise RunCaseExecutionCancelled(self._diagnostics_snapshot(cleaned)) from None
        except Exception as error:
            cleaned = await self._kill(deployment, "benchmark failed")
            raise RunCaseExecutionError(str(error), self._diagnostics_snapshot(cleaned)) from error

        cleaned = await self._kill(deployment, "benchmark complete")
        if scenario_result.get("status") == "failed":
            raise RunCaseExecutionError(
                str(scenario_result.get("error") or "benchmark execution failed"),
                self._diagnostics_snapshot(cleaned),
            )
        if cleaned.status != DeploymentStatus.CLEANED_UP:
            raise RunCaseExecutionError("deployment cleanup failed", self._diagnostics_snapshot(cleaned))
        return RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=guide.id,
            workload_id=case.workload_id,
            measurement_kind=scenario_result.get("measurement_kind", "measured"),
            metrics=scenario_result.get("metrics") or {},
            units=OptimalBenchSuiteCoreExecutor._metric_units(scenario_result.get("metrics") or {}),
            artifact_refs=[
                f"guide-artifact://{deployment.artifact.artifact_hash}",
                *list(scenario_result.get("artifact_refs") or []),
            ],
            deployment_config_signature=stable_hash(OptimalBenchSuiteCoreExecutor._build_config(guide)),
            evidence_refs=OptimalBenchSuiteCoreExecutor._evidence_refs(
                [*deployment.evidence_refs, *list(scenario_result.get("evidence_refs") or [])]
            ),
            quality={"kubernetes_diagnostics": self._diagnostics_snapshot(cleaned)}
            if self._diagnostics_snapshot(cleaned) is not None
            else {},
        )

    async def _kill(self, deployment: DeploymentExecution, reason: str) -> DeploymentExecution:
        return await self.deployment_service.kill(
            DeploymentKillRequest(
                execution_id=deployment.execution_id,
                expected_namespace=deployment.namespace,
                reason=reason,
            ),
            deployment,
        )

    @staticmethod
    def _diagnostics_snapshot(deployment: DeploymentExecution) -> dict[str, Any] | None:
        diagnostics = deployment.diagnostics.value if deployment.diagnostics else None
        if not isinstance(diagnostics, dict):
            return None
        snapshot = diagnostics.get("snapshot")
        return snapshot if isinstance(snapshot, dict) else None

    @staticmethod
    def _deployment_failure_detail(deployment: DeploymentExecution) -> str:
        diagnostics = deployment.diagnostics.value if deployment.diagnostics else {}
        if not isinstance(diagnostics, dict):
            return "deployment failed"
        reasons = diagnostics.get("reasons")
        if isinstance(reasons, list) and reasons:
            return "; ".join(str(reason) for reason in reasons)
        reason = diagnostics.get("reason")
        return str(reason) if reason else "deployment failed"
