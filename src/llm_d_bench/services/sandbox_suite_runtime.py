"""Sandbox-owned adapters that compose a real Evaluate suite runtime."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any, Protocol

from llm_d_bench.core.run_models import stable_hash
from llm_d_bench.services.guide_adapter import GuideDeploymentArtifact
from llm_d_bench.services.guide_catalog import GuideCatalog
from llm_d_bench.services.suite_runtime import SuiteRuntime


class BenchmarkScenarioClient(Protocol):
    """Benchmark transport boundary; implementations own network I/O and metrics."""

    async def run(
        self,
        *,
        endpoint_url: str,
        model_name: str,
        scenario: dict[str, Any],
        task_context: dict[str, Any],
        warmup_seconds: int,
        benchmark_tool: str,
        llmdbenchmark_root: str | None,
        llmdbenchmark_spec: str | None,
    ) -> dict[str, Any]:
        """Return normalized metrics plus optional artifact and evidence references."""


NamespaceFactory = Callable[[dict[str, Any], dict[str, Any]], str]


class SandboxSuiteRuntimeBuilder:
    """Build explicit execution ports from sandbox GuideAdapters and a benchmark client.

    The builder is intentionally supplied to ``create_app`` by deployment
    composition. It never probes clusters or creates a default runtime at app
    startup.
    """

    def __init__(
        self,
        catalog: GuideCatalog,
        scenario_client: BenchmarkScenarioClient,
        namespace_factory: NamespaceFactory,
        *,
        root_exists: Callable[[Any], bool] = lambda path: path.exists(),
        retain_namespace_on_failure: bool = False,
    ) -> None:
        self._catalog = catalog
        self._scenario_client = scenario_client
        self._namespace_factory = namespace_factory
        self._root_exists = root_exists
        self._retain_namespace_on_failure = retain_namespace_on_failure

    def build(self) -> SuiteRuntime:
        return SuiteRuntime(
            generate_values=self._render_values,
            deploy=self._deploy,
            run_scenario=self._run_scenario,
            teardown=self._teardown,
            root_exists=self._root_exists,
        )

    @staticmethod
    def _render_values(task_context: dict[str, Any], config: dict[str, Any]) -> str:
        """Create reproducible rendered input without leaking runtime-private fields."""
        public_config = {key: value for key, value in config.items() if not key.startswith("_")}
        payload = {
            "config": public_config,
            "dataset_ref": task_context.get("dataset_ref"),
            "model_name": task_context.get("model_name"),
            "sla": task_context.get("sla") or {},
        }
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)

    async def _deploy(self, task_context: dict[str, Any], config: dict[str, Any], values: str) -> bool:
        adapter = self._catalog.get_adapter(str(config.get("guide") or ""))
        if adapter is None:
            config["_deploy_error"] = "unsupported_guide_mapping"
            return False

        definition = adapter.discover()
        runtime_fields = {"config_id", "guide", "guide_variant", "type"}
        overrides = {
            key: value for key, value in config.items() if not key.startswith("_") and key not in runtime_fields
        }
        overrides["rendered_values_hash"] = stable_hash({"values": values})
        validation = adapter.validate_inputs(definition, task_context.get("cluster_snapshot") or {}, overrides)
        if not validation.accepted:
            config["_deploy_error"] = "; ".join(validation.reasons)
            return False

        artifact = await adapter.render(definition, overrides)
        namespace = self._namespace_factory(task_context, config)
        execution = await adapter.deploy(artifact, {"namespace": namespace, **task_context})
        readiness = await adapter.readiness(execution)
        if not readiness.accepted:
            config["_runtime_artifact"] = artifact
            config["_runtime_execution"] = execution
            config["_deploy_error"] = "; ".join(readiness.reasons) or "deployment_readiness_failed"
            return False

        endpoint_url = str(execution.get("endpoint_url") or task_context.get("endpoint_url") or "")
        if not endpoint_url:
            config["_runtime_artifact"] = artifact
            config["_runtime_execution"] = execution
            config["_deploy_error"] = "No endpoint URL available"
            return False
        config["_runtime_artifact"] = artifact
        config["_runtime_execution"] = execution
        config["_endpoint_url"] = endpoint_url
        config["_benchmark_namespace"] = namespace
        config["_artifact_refs"] = [f"guide-artifact://{artifact.artifact_hash}"]
        config["_evidence_refs"] = list(execution.get("evidence_refs") or [])
        return True

    async def _run_scenario(self, **kwargs: Any) -> dict[str, Any]:
        return await self._scenario_client.run(
            endpoint_url=kwargs["endpoint_url"],
            model_name=kwargs["model_name"],
            scenario=kwargs["scenario"],
            task_context=kwargs["task_context"],
            warmup_seconds=kwargs["warmup_seconds"],
            benchmark_tool=kwargs["benchmark_tool"],
            llmdbenchmark_root=kwargs["llmdbenchmark_root"],
            llmdbenchmark_spec=kwargs["llmdbenchmark_spec"],
            benchmark_namespace=kwargs.get("benchmark_namespace"),
        )

    async def _teardown(self, task_context: dict[str, Any], config: dict[str, Any]) -> None:
        artifact = config.get("_runtime_artifact")
        execution = config.get("_runtime_execution")
        if artifact is None or execution is None:
            return
        if self._retain_namespace_on_failure and config.get("_runtime_failed"):
            namespace = str(execution.get("namespace") or "")
            if namespace:
                config.setdefault("_retained_evidence_refs", []).append(f"retained-namespace://{namespace}")
            return
        if not isinstance(artifact, GuideDeploymentArtifact):
            raise TypeError("runtime deployment artifact has an invalid type")
        adapter = self._catalog.get_adapter(artifact.guide_id)
        if adapter is None:
            raise RuntimeError("unsupported_guide_mapping during cleanup")
        diagnostics = getattr(adapter, "diagnostics", None)
        if callable(diagnostics):
            snapshot = await diagnostics(execution)
            if isinstance(snapshot, dict):
                config["_diagnostics_snapshot"] = snapshot
        cleanup = await adapter.cleanup(execution, artifact)
        if not cleanup.get("cleaned_up", False):
            raise RuntimeError(cleanup.get("error") or "deployment cleanup failed")
