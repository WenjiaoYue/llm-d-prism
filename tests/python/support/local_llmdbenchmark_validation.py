"""Test-only deploy validation using the existing local llmdbenchmark client."""

from __future__ import annotations

from typing import Any, Protocol

from llm_d_bench.deploy import BenchmarkDeploymentInput


class LocalBenchmarkClient(Protocol):
    async def run(self, **kwargs: Any) -> dict[str, Any]: ...


class DeployLlmdBenchmarkValidator:
    """Validate a ready deployment with a fixed minimal workload profile."""

    def __init__(
        self,
        client: LocalBenchmarkClient,
        *,
        model_name: str,
        profile_file: str = "sanity_random.yaml",
    ) -> None:
        self._client = client
        self._model_name = model_name
        self._profile_file = profile_file

    async def validate(self, deployment: BenchmarkDeploymentInput) -> dict[str, Any]:
        result = await self._client.run(
            endpoint_url=deployment.endpoint.url,
            model_name=deployment.endpoint.model_ref or self._model_name,
            benchmark_namespace=deployment.namespace,
            scenario={"profile_file": self._profile_file},
        )
        return {
            "artifact_refs": list(result.get("artifact_refs") or []),
            "evidence_refs": list(result.get("evidence_refs") or []),
            "measurement_kind": result.get("measurement_kind"),
        }