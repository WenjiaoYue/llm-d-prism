"""BRV 0.2 export and Prism Result Store publication boundary."""

from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import dataclass
from datetime import UTC
from typing import Any, Protocol
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import NAMESPACE_URL, uuid5

from llm_d_bench.core.publication_models import PublicationStatus, ResultPublication
from llm_d_bench.core.run_models import Run, RunResult, stable_hash
from llm_d_bench.core.run_store import JsonRunStore


class PrismPublicationError(ValueError):
    """Raised when a Run cannot be represented as a valid Prism payload."""


class PrismSubmissionError(RuntimeError):
    """Raised when Prism rejects or cannot receive a payload."""

    def __init__(self, detail: str, *, outcome_unknown: bool = False) -> None:
        super().__init__(detail)
        self.outcome_unknown = outcome_unknown


class PublicationConflictError(RuntimeError):
    """Raised when a retry cannot safely use the recorded publication."""


class PrismResultClient(Protocol):
    async def submit(self, payload: dict[str, Any], *, target_state: str) -> dict[str, Any]:
        """Submit a validated BRV 0.2 payload and return Prism's response."""


@dataclass(frozen=True)
class PrismHttpClient:
    """Small explicit client for Prism's authenticated result-submission API."""

    base_url: str
    service_token: str
    timeout_seconds: float = 15.0

    @classmethod
    def from_environment(cls) -> PrismHttpClient:
        base_url = os.environ.get("LLM_D_BENCH_PRISM_URL", "")
        service_token = os.environ.get("LLM_D_BENCH_PRISM_SERVICE_TOKEN", "")
        timeout_value = os.environ.get("LLM_D_BENCH_PRISM_TIMEOUT_SECONDS", "15")
        if not base_url or not service_token:
            raise ValueError("LLM_D_BENCH_PRISM_URL and LLM_D_BENCH_PRISM_SERVICE_TOKEN are required")
        try:
            timeout_seconds = float(timeout_value)
        except ValueError as error:
            raise ValueError("LLM_D_BENCH_PRISM_TIMEOUT_SECONDS must be a number") from error
        if not 1 <= timeout_seconds <= 60:
            raise ValueError("LLM_D_BENCH_PRISM_TIMEOUT_SECONDS must be between 1 and 60")
        parsed = urlsplit(base_url)
        local_hosts = {"localhost", "127.0.0.1", "::1"}
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username
            or parsed.password
            or parsed.query
            or parsed.fragment
            or (parsed.scheme != "https" and parsed.hostname not in local_hosts)
        ):
            raise ValueError("LLM_D_BENCH_PRISM_URL must be an HTTPS Prism origin or a loopback HTTP origin")
        return cls(base_url=base_url.rstrip("/"), service_token=service_token, timeout_seconds=timeout_seconds)

    async def submit(self, payload: dict[str, Any], *, target_state: str) -> dict[str, Any]:
        return await asyncio.to_thread(self._submit_sync, payload, target_state)

    def _submit_sync(self, payload: dict[str, Any], target_state: str) -> dict[str, Any]:
        url = f"{self.base_url.rstrip('/')}/api/results?targetState={target_state}"
        request = Request(  # noqa: S310 - configured Prism URL
            url,
            data=json.dumps(payload, ensure_ascii=True).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "X-Prism-Service-Token": self.service_token,
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=self.timeout_seconds) as response:  # noqa: S310 - configured Prism URL
                body = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            detail = _redact_prism_detail(error.read().decode("utf-8", errors="replace"))
            raise PrismSubmissionError(f"Prism returned HTTP {error.code}: {detail}") from error
        except (URLError, TimeoutError) as error:
            raise PrismSubmissionError("Prism result service outcome is unknown", outcome_unknown=True) from error
        if not body.get("success") or not body.get("runId"):
            raise PrismSubmissionError("Prism response did not contain a successful server run ID")
        return body


def _redact_prism_detail(value: str) -> str:
    """Keep remote error context without allowing secret values into RunStore."""
    detail = value[:1_024]
    detail = re.sub(r"(?i)bearer\s+\S+", "Bearer [REDACTED]", detail)
    return re.sub(r"(?i)(token|password|secret|authorization)\s*[:=]\s*\S+", r"\1=[REDACTED]", detail)


class PrismResultExporter:
    """Maps measured Evaluate results to Prism's public BRV 0.2 contract."""

    def export(self, run: Run) -> dict[str, Any]:
        successful = self._successful_results(run)
        if not successful:
            raise PrismPublicationError("no successful RunCases are available for Prism publication")

        guide_by_id = {guide.id: guide for guide in run.guides}
        workload_by_id = {workload.workload_id: workload for workload in run.workloads}
        first_guide = guide_by_id[successful[0].guide_id]
        model_name = first_guide.model_id
        hardware = self._hardware(first_guide.deployment_config)
        if not model_name:
            raise PrismPublicationError("successful RunCases require guide model_id for Prism publication")

        entries: list[dict[str, Any]] = []
        for stage_index, result in enumerate(successful):
            guide = guide_by_id[result.guide_id]
            if guide.model_id != model_name:
                raise PrismPublicationError(
                    "a Prism payload cannot combine successful RunCases with different model_id values"
                )
            if self._hardware(guide.deployment_config) != hardware:
                raise PrismPublicationError(
                    "a Prism payload cannot combine successful RunCases with different hardware"
                )
            workload = workload_by_id[result.workload_id]
            entries.append(
                self._entry(
                    run=run,
                    result=result,
                    guide=guide,
                    workload=workload,
                    model_name=model_name,
                    hardware=hardware,
                    stage_index=stage_index,
                )
            )

        failed_cases = [
            case for case in run.cases if case.parent_case_id is None and case.status.value == "failed"
        ]
        warnings = [
            "RunCase "
            f"{case.id} was not published: "
            f"{case.failure.code if case.failure and case.failure.code else 'failed'}"
            for case in failed_cases
        ]
        evidence = self._refs(successful, "evidence_refs")
        manifests = self._manifest_refs(successful)
        return {
            "runId": str(uuid5(NAMESPACE_URL, f"llm-d-bench/prism/run/{run.id}")),
            "runLabel": str(run.input_spec.get("name") or f"Evaluate {run.id}"),
            "model_name": model_name,
            "hardware": hardware,
            "format": "brv02",
            "well_lit_path": first_guide.guide_ref,
            "inference_tool": str(first_guide.deployment_config.get("inference_tool") or "llm-d"),
            "run_metadata": {
                "optimalbench_run_id": run.id,
                "suite_id": run.id,
                "publication_warnings": warnings,
            },
            "manifests": manifests or None,
            "evidence": evidence or None,
            "entries": entries,
        }

    @staticmethod
    def _successful_results(run: Run) -> list[RunResult]:
        positions = {case.id: index for index, case in enumerate(run.cases)}
        return sorted(run.results, key=lambda result: positions.get(result.run_case_id, 10**9))

    @staticmethod
    def _hardware(config: dict[str, Any]) -> dict[str, Any]:
        name = config.get("hardware_name")
        count = config.get("accelerator_count")
        if not isinstance(name, str) or not name or name.lower() == "unknown":
            raise PrismPublicationError("guide deployment_config.hardware_name is required for Prism publication")
        if not isinstance(count, int) or count < 1:
            raise PrismPublicationError("guide deployment_config.accelerator_count must be a positive integer")
        return {"hardware_name": name, "accelerator_count": count}

    def _entry(
        self,
        *,
        run: Run,
        result: RunResult,
        guide: Any,
        workload: Any,
        model_name: str,
        hardware: dict[str, Any],
        stage_index: int,
    ) -> dict[str, Any]:
        raw_report = self._raw_report(
            run=run,
            result=result,
            guide=guide,
            workload=workload,
            model_name=model_name,
            hardware=hardware,
            stage_index=stage_index,
        )
        return {
            "run_id": str(uuid5(NAMESPACE_URL, f"llm-d-bench/prism/case/{result.run_case_id}")),
            "run_description": str(run.input_spec.get("name") or f"Evaluate {run.id}"),
            "filename": f"benchmark_report_v0.2_stage_{stage_index}.json",
            "prism_stage_index": stage_index,
            "raw_report": raw_report,
        }

    def _raw_report(
        self,
        *,
        run: Run,
        result: RunResult,
        guide: Any,
        workload: Any,
        model_name: str,
        hardware: dict[str, Any],
        stage_index: int,
    ) -> dict[str, Any]:
        metrics = result.metrics
        output_rate = self._number(metrics, "throughput_tps", "tokens_per_second")
        request_rate = self._number(metrics, "throughput_rps")
        latency_seconds = self._latency_seconds(metrics)
        if output_rate is None and request_rate is None:
            raise PrismPublicationError(f"RunCase {result.run_case_id} has no publishable throughput metric")
        if latency_seconds is None:
            raise PrismPublicationError(f"RunCase {result.run_case_id} has no publishable latency metric")
        return {
            "version": "0.2",
            "run": {
                "uid": result.run_case_id,
                "time": {"start": result.created_at.astimezone(UTC).isoformat().replace("+00:00", "Z")},
                "description": str(run.input_spec.get("name") or f"Evaluate {run.id}"),
            },
            "workload": {"stage": stage_index},
            "scenario": {
                "stack": [
                    {
                        "standardized": {
                            "kind": "inference_engine",
                            "role": "aggregate",
                            "tool": str(guide.deployment_config.get("inference_tool") or "llm-d"),
                            "model": {"name": model_name},
                            "accelerator": {"model": hardware["hardware_name"], "count": hardware["accelerator_count"]},
                        }
                    }
                ],
                "load": {
                    "standardized": {
                        "stage": stage_index,
                        "tool": "llmdbenchmark",
                        "input_seq_len": {"value": workload.workload_snapshot.get("avg_input_tokens")},
                        "output_seq_len": {"value": workload.workload_snapshot.get("avg_output_tokens")},
                        "rate_qps": workload.workload_snapshot.get("qps"),
                    },
                    "metadata": {
                        "optimalbench_run_id": run.id,
                        "run_case_id": result.run_case_id,
                        "guide_id": guide.id,
                        "guide_ref": guide.guide_ref,
                        "guide_variant": guide.guide_variant,
                        "workload_id": workload.workload_id,
                        "workload_version": workload.version,
                        "workload_ordinal": workload.workload_ordinal,
                        "workload_snapshot_hash": workload.workload_snapshot_hash,
                    },
                },
            },
            "results": {
                "request_performance": {
                    "aggregate": {
                        "throughput": {
                            "output_token_rate": {"mean": output_rate},
                            "request_rate": {"mean": request_rate},
                        },
                        "latency": {"time_to_first_token": {"p99": latency_seconds}},
                    }
                }
            },
        }

    @staticmethod
    def _number(metrics: dict[str, Any], *names: str) -> float | None:
        for name in names:
            value = metrics.get(name)
            if isinstance(value, (int, float)) and value >= 0:
                return float(value)
        return None

    def _latency_seconds(self, metrics: dict[str, Any]) -> float | None:
        for name in ("ttft_ms_p95", "ttft_ms_p99", "ttft_ms", "latency_ms_p99"):
            value = self._number(metrics, name)
            if value is not None:
                return value / 1000
        return None

    @staticmethod
    def _refs(results: list[RunResult], attribute: str) -> dict[str, str]:
        refs: dict[str, str] = {}
        for result in results:
            for index, ref in enumerate(getattr(result, attribute)):
                if isinstance(ref, dict):
                    value = ref.get("uri") or ref.get("url")
                    if value:
                        refs[f"{result.run_case_id}-{index}"] = str(value)
        return refs

    @staticmethod
    def _manifest_refs(results: list[RunResult]) -> dict[str, str]:
        refs: dict[str, str] = {}
        for result in results:
            for index, ref in enumerate(result.artifact_refs):
                refs[f"{result.run_case_id}-{index}"] = ref
        return refs


class ResultPublicationService:
    def __init__(
        self,
        store: JsonRunStore,
        client: PrismResultClient,
        exporter: PrismResultExporter | None = None,
    ) -> None:
        self._store = store
        self._client = client
        self._exporter = exporter or PrismResultExporter()

    async def publish(self, run_id: str, *, target_state: str = "submitted_pending_review") -> ResultPublication:
        run = self._store.get_run(run_id)
        if run is None:
            raise PrismPublicationError(f"run not found: {run_id}")
        payload = self._exporter.export(run)
        payload_hash = stable_hash(payload)
        publication = self._store.get_publication_by_payload_hash(run_id, payload_hash)
        if publication is not None and publication.status == PublicationStatus.SUBMITTED:
            return publication
        publication = publication or self._store.create_publication(
            ResultPublication(run_id=run_id, payload_hash=payload_hash, target_state=target_state)
        )
        return await self._submit(publication, payload)

    async def retry(self, run_id: str, publication_id: str) -> ResultPublication:
        publication = self._store.get_publication(publication_id)
        if publication is None or publication.run_id != run_id:
            raise PrismPublicationError(f"publication not found: {publication_id}")
        if publication.status == PublicationStatus.SUBMITTED:
            return publication
        if publication.status != PublicationStatus.FAILED:
            raise PublicationConflictError("only failed publications may be retried")
        if publication.failure_code == "prism_submission_outcome_unknown":
            raise PublicationConflictError(
                "publication outcome is unknown; verify Prism Result Store before creating another submission"
            )
        run = self._store.get_run(run_id)
        if run is None:
            raise PrismPublicationError(f"run not found: {run_id}")
        payload = self._exporter.export(run)
        if stable_hash(payload) != publication.payload_hash:
            raise PublicationConflictError("publication payload changed; create a new publication instead")
        return await self._submit(publication, payload)

    async def _submit(self, publication: ResultPublication, payload: dict[str, Any]) -> ResultPublication:
        try:
            response = await self._client.submit(payload, target_state=publication.target_state)
        except PrismSubmissionError as error:
            return self._store.update_publication(
                publication.id,
                status=PublicationStatus.FAILED,
                failure_code=(
                    "prism_submission_outcome_unknown" if error.outcome_unknown else "prism_submission_failed"
                ),
                failure_detail=str(error),
            )
        return self._store.update_publication(
            publication.id,
            status=PublicationStatus.SUBMITTED,
            prism_run_id=str(response["runId"]),
            prism_state=str(response.get("state") or publication.target_state),
        )
