"""Sandbox-owned execution core extracted from OptimalBench benchmark suites."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from datetime import datetime
from pathlib import Path
from typing import Any

AsyncDeploy = Callable[[dict[str, Any], dict[str, Any], str], Awaitable[bool]]
AsyncTeardown = Callable[[dict[str, Any], dict[str, Any]], Awaitable[None]]
AsyncScenario = Callable[..., Awaitable[dict[str, Any]]]
ValuesGenerator = Callable[[dict[str, Any], dict[str, Any]], str]
LogCallback = Callable[[str], None]


class SuiteExecutionCancelledError(RuntimeError):
    """Cancellation outcome that retains diagnostics captured during teardown."""

    def __init__(self, diagnostics_snapshot: dict[str, Any] | None = None) -> None:
        super().__init__("benchmark execution cancelled")
        self.diagnostics_snapshot = diagnostics_snapshot


class OptimalBenchSuiteCore:
    """Preserve the legacy suite lifecycle behind sandbox-owned dependency ports."""

    def __init__(
        self,
        *,
        generate_values: ValuesGenerator,
        deploy: AsyncDeploy,
        run_scenario: AsyncScenario,
        teardown: AsyncTeardown,
        now: Callable[[], datetime] = datetime.now,
        root_exists: Callable[[Path], bool] = Path.exists,
    ) -> None:
        self._generate_values = generate_values
        self._deploy = deploy
        self._run_scenario = run_scenario
        self._teardown = teardown
        self._now = now
        self._root_exists = root_exists

    async def run(
        self,
        config: dict[str, Any],
        scenarios: list[dict[str, Any]],
        task_context: dict[str, Any],
        log_callback: LogCallback | None = None,
        benchmark_tool: str = "llmdbenchmark",
        llmdbenchmark_root: str | None = None,
    ) -> dict[str, Any]:
        """Deploy once, execute all scenarios, and always restore process environment."""
        config_id = config.get("config_id", "unknown")
        config_type = config.get("type", "unknown")
        resolved_tool = (benchmark_tool or task_context.get("benchmark_tool") or "llmdbenchmark").strip().lower()
        previous_root: str | None = None

        def log(message: str) -> None:
            if log_callback is not None:
                log_callback(message)

        result: dict[str, Any] = {
            "config_id": config_id,
            "config_type": config_type,
            "config": config,
            "benchmark_tool": benchmark_tool,
            "llmdbenchmark_root": llmdbenchmark_root,
            "status": "pending",
            "scenario_results": [],
            "error": None,
            "artifact_refs": [],
            "evidence_refs": [],
            "started_at": self._now().isoformat(),
        }
        cleanup_attempted = False

        async def cleanup() -> None:
            nonlocal cleanup_attempted
            cleanup_attempted = True
            await self._teardown(task_context, config)
            snapshot = config.get("_diagnostics_snapshot")
            if isinstance(snapshot, dict):
                result["diagnostics_snapshot"] = snapshot

        try:
            log(f"Deploying {config_type} config: {config_id}")
            if resolved_tool == "llmdbenchmark":
                configured_root = llmdbenchmark_root or task_context.get("llmdbenchmark_root")
                root = Path(configured_root or "/root/wenxin/llm-d-benchmark")
                if not self._root_exists(root):
                    raise FileNotFoundError(
                        f"LLMDBENCH_ROOT not found: {root}. "
                        "Set a valid llm-d-benchmark checkout before starting the search."
                    )
                previous_root = os.environ.get("LLMDBENCH_ROOT")
                os.environ["LLMDBENCH_ROOT"] = str(root)
                result["llmdbenchmark_root"] = str(root)
                log(f"Using llmdbenchmark root: {root}")

            values_content = self._generate_values(task_context, config)
            config["_values_content"] = values_content
            if not await self._deploy(task_context, config, values_content):
                error = config.get("_deploy_error", "Deployment failed")
                pod_logs = config.get("_pod_logs", "")
                log(f"Deployment failed for {config_id}: {error}")
                config["_runtime_failed"] = True
                await cleanup()
                result.update(status="deploy_failed", error=error, pod_logs=pod_logs)
                return result

            result["deployed_at"] = self._now().isoformat()
            result["artifact_refs"].extend(config.get("_artifact_refs") or [])
            result["evidence_refs"].extend(config.get("_evidence_refs") or [])
            endpoint_url = config.get("_endpoint_url")
            if not endpoint_url:
                config["_runtime_failed"] = True
                await cleanup()
                result.update(status="deploy_failed", error="No endpoint URL available")
                return result

            warmup_seconds = task_context.get("warmup_seconds", 10) if task_context.get("warmup_enabled", True) else 0
            for index, scenario in enumerate(scenarios):
                scenario_name = scenario.get("name", f"scenario-{index}")
                full_name = f"{scenario.get('suite_name', 'test')}/{scenario_name}"
                try:
                    scenario_result = await self._run_scenario(
                        endpoint_url=endpoint_url,
                        model_name=task_context.get("model_name", "model"),
                        scenario=scenario,
                        task_context=task_context,
                        warmup_seconds=warmup_seconds if index == 0 else 0,
                        benchmark_tool=resolved_tool,
                        llmdbenchmark_root=result.get("llmdbenchmark_root") or task_context.get("llmdbenchmark_root"),
                        llmdbenchmark_spec=(
                            config.get("guide")
                            or task_context.get("llmdbenchmark_spec")
                            or task_context.get("baseline_guide")
                        ),
                        benchmark_namespace=config.get("_benchmark_namespace"),
                        log_callback=log_callback,
                    )
                    scenario_result["scenario_name"] = full_name
                    result["scenario_results"].append(scenario_result)
                    result["artifact_refs"].extend(scenario_result.get("artifact_refs") or [])
                    result["evidence_refs"].extend(scenario_result.get("evidence_refs") or [])
                except Exception as error:
                    log(f"Scenario {full_name} failed: {error}")
                    result["scenario_results"].append(
                        {
                            "scenario_name": full_name,
                            "status": "failed",
                            "error": str(error),
                            "completed_at": self._now().isoformat(),
                        }
                    )

            config["_runtime_failed"] = any(item.get("status") == "failed" for item in result["scenario_results"])
            await cleanup()
            result["evidence_refs"].extend(config.get("_retained_evidence_refs") or [])
            failed_count = sum(item.get("status") == "failed" for item in result["scenario_results"])
            result["status"] = (
                "benchmark_failed" if failed_count == len(scenarios) else "partial" if failed_count else "completed"
            )
            result["completed_at"] = self._now().isoformat()
            return result
        except asyncio.CancelledError:
            config["_runtime_failed"] = True
            if not cleanup_attempted:
                try:
                    await cleanup()
                    result["evidence_refs"].extend(config.get("_retained_evidence_refs") or [])
                except Exception as cleanup_error:
                    result["warnings"].append(f"cleanup failed: {cleanup_error}")
            snapshot = result.get("diagnostics_snapshot")
            raise SuiteExecutionCancelledError(snapshot if isinstance(snapshot, dict) else None) from None
        except Exception as error:
            config["_runtime_failed"] = True
            result.update(status="error", error=str(error), completed_at=self._now().isoformat())
            if not cleanup_attempted:
                try:
                    await cleanup()
                    result["evidence_refs"].extend(config.get("_retained_evidence_refs") or [])
                except Exception as cleanup_error:
                    result["warnings"].append(f"cleanup failed: {cleanup_error}")
            return result
        finally:
            if resolved_tool == "llmdbenchmark":
                if previous_root is None:
                    os.environ.pop("LLMDBENCH_ROOT", None)
                else:
                    os.environ["LLMDBENCH_ROOT"] = previous_root
