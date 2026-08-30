"""Flow Map data assembly for deployment profiling.

Discovers a deployment's serving components (EPP / prefill / decode) from the
cluster and joins them with live Prometheus rates so the UI can render request
and token flow between hops, plus per-component queue depth.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from datetime import datetime, timezone

import httpx

from llm_d_bench.deploy.monitoring import (
    CENTRAL_NAMESPACE,
    _deployment_target,
    _discover_epp_service,
)
from llm_d_bench.monitoring.cluster_stack.service import (
    _PROMETHEUS_PORT,
    _find_service,
    _service_name,
    _service_port,
)
from llm_d_bench.simulation.backends import live_summary_from_artifacts
from llm_d_bench.simulation.service import latest_task_for_deployment
from llm_d_bench.utils.kubernetes import (
    PortForwardError,
    ensure_port_forward,
    list_resources,
)

from .models import (
    FlowMapComponent,
    FlowMapEdge,
    FlowMapInstance,
    FlowMapResponse,
    FlowMapSimulation,
)

logger = logging.getLogger(__name__)

COMPONENT_LABELS = {
    "epp": "Endpoint Picker (EPP)",
    "prefill": "Prefill",
    "decode": "Decode",
}
FLOW_ORDER = ["epp", "prefill", "decode"]
# PromQL lookback range, derived from the deployment monitors' scrape interval
# (deploy/monitoring.py SCRAPE_INTERVAL = 5s). ``irate``/``rate`` need at least
# two samples in the range to produce a value — a range equal to the scrape
# interval regularly contains only one sample (the sample at the range's left
# edge is excluded), which yields an empty result and reads as 0. Two scrapes
# (10s) is the minimum that reliably returns a rate; the value still refreshes
# on every 5s scrape, so freshness is unchanged.
RATE_WINDOW = "10s"
# Failure counters are sparse — a finished_reason=abort|error increment may
# only land on every Nth scrape. ``rate()`` averages over the range, so use
# the same 2-scrape range as ``RATE_WINDOW``: it spans two samples reliably
# (no empty result) while holding a failure visible for ~10s so none is
# dropped.
FAIL_RATE_WINDOW = "10s"
# vLLM's ``request_success_total`` counter is labelled by ``finished_reason``:
# stop/length/repetition are normal completions; abort/error are failures.
SUCCESS_REASONS = "stop|length|repetition"
FAIL_REASONS = "abort|error"

# Component discovery shells out to ``kubectl`` several times per request.
# Cache the result briefly so the sub-second realtime polling loop doesn't pay
# that subprocess cost on every refresh.
_COMPONENT_CACHE_TTL = 15.0
_components_cache: dict[tuple[str, str | None], tuple[float, dict[str, list[str]]]] = {}

# The bound simulation task's live summary is re-derived from in-progress
# artifacts on every poll while a run is active, so the client-side timeout /
# HTTP-error rates track the current run. Cache it only briefly (aligned with
# the 5s scrape interval) to bound the cost of re-reading the artifact file.
_SIMULATION_CACHE_TTL = 5.0
_simulation_cache: dict[tuple[str, str], tuple[float, FlowMapSimulation | None]] = {}


async def _prometheus_local_port(cluster_id: str | None) -> int | None:
    """Open (or reuse) a tunnel to the central Prometheus and return its port."""
    services = await list_resources(
        "services", namespace=CENTRAL_NAMESPACE, cluster_id=cluster_id
    )
    prom = _find_service(services, lambda name: name.endswith("-prometheus"))
    if prom is None:
        return None
    service = _service_name(prom)
    port = _service_port(prom, _PROMETHEUS_PORT)
    try:
        forward = await ensure_port_forward(
            CENTRAL_NAMESPACE, service, port, cluster_id=cluster_id
        )
        return forward.local_port
    except PortForwardError:
        logger.warning("Unable to open Prometheus tunnel for flow map", exc_info=True)
        return None


async def _query(client: httpx.AsyncClient, promql: str) -> list[dict]:
    try:
        response = await client.get("/api/v1/query", params={"query": promql})
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError):
        return []
    if payload.get("status") != "success":
        return []
    return (payload.get("data") or {}).get("result") or []


def _scalar(results: list[dict]) -> float | None:
    """Sum a Prometheus instant-query result set, ignoring NaN/Inf samples."""
    total = 0.0
    found = False
    for entry in results:
        value = entry.get("value")
        if not value or len(value) < 2:
            continue
        try:
            number = float(value[1])
        except (TypeError, ValueError):
            continue
        if math.isnan(number) or math.isinf(number):
            continue
        total += number
        found = True
    return total if found else None


def _scalar_map(results: list[dict], label: str) -> dict[str, float]:
    """Group a Prometheus result set by a label, summing each group's value."""
    out: dict[str, float] = {}
    for entry in results:
        value = entry.get("value")
        if not value or len(value) < 2:
            continue
        try:
            number = float(value[1])
        except (TypeError, ValueError):
            continue
        if math.isnan(number) or math.isinf(number):
            continue
        metric = entry.get("metric") or {}
        key = str(metric.get(label) or "")
        if not key:
            continue
        out[key] = out.get(key, 0.0) + number
    return out


def _pod_role(pod: dict) -> str | None:
    metadata = pod.get("metadata") or {}
    labels = dict(metadata.get("labels") or {})
    role = str(labels.get("llm-d.ai/role") or "")
    if role in ("prefill", "decode"):
        return role
    name = str(metadata.get("name") or "").lower()
    if "prefill" in name:
        return "prefill"
    if "decode" in name:
        return "decode"
    return None


async def _discover_components(
    namespace: str, cluster_id: str | None
) -> dict[str, list[str]]:
    key = (namespace, cluster_id)
    cached = _components_cache.get(key)
    if cached is not None:
        cached_at, instances = cached
        if time.monotonic() - cached_at < _COMPONENT_CACHE_TTL:
            return instances

    instances = await _discover_components_uncached(namespace, cluster_id)
    _components_cache[key] = (time.monotonic(), instances)
    return instances


async def _discover_components_uncached(
    namespace: str, cluster_id: str | None
) -> dict[str, list[str]]:
    instances: dict[str, list[str]] = {"epp": [], "prefill": [], "decode": []}
    pods = await list_resources("pods", namespace=namespace, cluster_id=cluster_id)
    for pod in pods:
        role = _pod_role(pod)
        name = str((pod.get("metadata") or {}).get("name") or "")
        if role and name:
            instances[role].append(name)
    epp = await _discover_epp_service(namespace, cluster_id)
    if epp and epp.get("name"):
        instances["epp"] = [str(epp["name"])]
    for role in FLOW_ORDER:
        instances[role] = sorted(set(instances[role]))
    return instances


# Client-side flow is shown as a *current* rate over a short trailing window
# so the map tracks live traffic. 5s matches the Prometheus scrape interval
# and is long enough to catch bursty failures without the 1s window's
# flicker-to-zero problem; an idle window still reads 0.
_SIMULATION_RATE_WINDOW = 5.0


def _timeline_rate(
    timeline: object,
    count_key: str,
    window: float = _SIMULATION_RATE_WINDOW,
    window_end: float | None = None,
) -> float | None:
    """Per-second rate of ``count_key`` over the timeline's trailing window.

    The window ends at ``window_end`` (seconds since run start, i.e. the run's
    current elapsed time). When omitted it falls back to the timeline's own
    final bucket, which is only valid for a finished run. Buckets only
    partially inside the window are counted proportionally to their overlap,
    so the result is a smooth rate rather than a bucket-sum. A window that
    falls entirely after the last recorded activity returns ``0.0`` (idle).
    """
    if not isinstance(timeline, list) or not timeline:
        return None
    if window_end is None:
        last_end: float | None = None
        for bucket in timeline:
            if not isinstance(bucket, dict):
                continue
            end = bucket.get("end_seconds")
            if isinstance(end, (int, float)) and math.isfinite(end):
                last_end = max(last_end or 0.0, float(end))
        window_end = last_end
    if window_end is None or window_end <= 0:
        return None
    window_start = max(0.0, window_end - window)
    total = 0.0
    covered = 0.0
    for bucket in timeline:
        if not isinstance(bucket, dict):
            continue
        start = bucket.get("start_seconds")
        end = bucket.get("end_seconds")
        if not isinstance(start, (int, float)) or not isinstance(end, (int, float)):
            continue
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            continue
        lo = max(float(start), window_start)
        hi = min(float(end), window_end)
        if hi <= lo:
            continue
        count = bucket.get(count_key)
        if isinstance(count, (int, float)) and math.isfinite(count):
            total += float(count) * ((hi - lo) / (end - start))
        covered += hi - lo
    if covered <= 0:
        return 0.0
    return total / covered


def _run_elapsed_seconds(task) -> float | None:
    """Seconds since the simulation task started, measured against wall-clock now.

    Anchors the trailing rate window to the current moment so an idle or
    completed run (whose timeline is frozen in the past) reads 0 instead of
    replaying its last activity forever.
    """
    started = getattr(task, "started_at", None)
    if not started:
        return None
    try:
        start = datetime.fromisoformat(str(started).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if start.tzinfo is None:
        start = start.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - start).total_seconds()


async def _simulation_flow(run_id: str, case_id: str) -> FlowMapSimulation | None:
    """Resolve the deployment's bound simulation task and derive client flow.

    Splits the simulation's failures into client-side timeouts (``status_code``
    is null — the client never received an HTTP response) and backend errors
    (a 4xx/5xx response), then converts each into a per-second rate over a
    trailing window (see ``_SIMULATION_RATE_WINDOW``) so the flow map shows
    current traffic rather than a diluted lifetime average.
    """
    key = (run_id, case_id)
    cached = _simulation_cache.get(key)
    if cached is not None:
        cached_at, summary = cached
        if time.monotonic() - cached_at < _SIMULATION_CACHE_TTL:
            return summary

    summary: FlowMapSimulation | None = None
    try:
        task = await latest_task_for_deployment(run_id, case_id)
    except Exception:
        logger.warning("Unable to resolve simulation task for flow map", exc_info=True)
        task = None
    if task is not None:
        payload = None
        if task.result is not None and isinstance(task.result.summary, dict):
            payload = task.result.summary
        elif isinstance(task.live_summary, dict):
            payload = task.live_summary
        elif task.status == "running":
            # A running task has no persisted result, and ``load_task`` doesn't
            # attach a live summary. Derive one from the in-progress artifacts
            # so the flow map reflects live client traffic instead of going
            # blank until the run completes.
            try:
                payload = await asyncio.to_thread(live_summary_from_artifacts, task)
            except Exception:
                logger.warning(
                    "Unable to compute live simulation summary for flow map",
                    exc_info=True,
                )
                payload = None
        if payload is not None:
            duration = payload.get("duration_seconds")
            total = payload.get("total_requests")
            successful = payload.get("successful_requests")
            failed = payload.get("failed_requests")
            timeouts: float | None = None
            backend_errors: float | None = None
            breakdown = payload.get("status_code_breakdown")
            if isinstance(breakdown, list):
                timeouts = 0.0
                backend_errors = 0.0
                for entry in breakdown:
                    if not isinstance(entry, dict):
                        continue
                    count = entry.get("count")
                    if not isinstance(count, (int, float)):
                        continue
                    if entry.get("status_code") is None:
                        timeouts += float(count)
                    else:
                        backend_errors += float(count)

            # Client-side flow rates over a trailing window anchored to *now*
            # (the run's elapsed wall-clock time), so the map tracks current
            # traffic: an active run shows its live success/fail rate (4xx /
            # timeout included), while an idle or completed run reads 0 rather
            # than replaying a frozen historical value. Failures are split
            # using the *window's own* per-bucket timeout/backend counts, not
            # the lifetime ``status_code_breakdown`` — scaling the window rate
            # by a lifetime share diluted backend 4xx/5xx failures (a small,
            # concentrated burst) to near-zero and made them invisible.
            success_rate: float | None = None
            arrival_rate: float | None = None
            timeout_rate: float | None = None
            backend_rate: float | None = None
            timeline = payload.get("completion_timeline")
            # The timeline buckets are relative to the first request's arrival
            # (``timeline_origin_seconds``), not the task's ``started_at``. The
            # backend warm-up gap between the two (aiperf startup, ~10s here)
            # would otherwise push a 5s trailing window entirely past the live
            # timeline's tail and zero every rate while the run is actively
            # failing. Anchor the window to the timeline's own origin so a
            # running run reads its live tail and an idle/finished run (now
            # minus origin beyond the frozen timeline) still slides to 0.
            window_end = _run_elapsed_seconds(task)
            origin = payload.get("timeline_origin_seconds")
            if isinstance(origin, (int, float)) and math.isfinite(origin) and origin > 0:
                window_end = time.time() - float(origin)
            if window_end is not None:
                success_rate = _timeline_rate(
                    timeline, "successful_requests", window_end=window_end
                )
                arrival_rate = _timeline_rate(
                    timeline, "arrived_requests", window_end=window_end
                )
                timeout_rate = _timeline_rate(
                    timeline, "client_timeout_requests", window_end=window_end
                )
                backend_rate = _timeline_rate(
                    timeline, "backend_error_requests", window_end=window_end
                )
            summary = FlowMapSimulation(
                task_id=task.id,
                duration_seconds=duration,
                total_requests=total,
                successful_requests=successful,
                failed_requests=failed,
                client_timeout_requests=timeouts,
                backend_error_requests=backend_errors,
                arrival_request_rate=arrival_rate,
                success_request_rate=success_rate,
                failed_request_rate=(
                    (timeout_rate or 0.0) + (backend_rate or 0.0)
                    if timeout_rate is not None or backend_rate is not None
                    else None
                ),
                client_timeout_rate=timeout_rate,
                backend_error_rate=backend_rate,
            )
    _simulation_cache[key] = (time.monotonic(), summary)
    return summary


def _sum_metrics(
    metrics_by_name: dict[str, dict[str, float | None]]
) -> dict[str, float | None]:
    """Sum per-instance metrics into component-level totals."""
    totals: dict[str, float | None] = {}
    for metrics in metrics_by_name.values():
        for field, value in metrics.items():
            if value is None:
                continue
            totals[field] = (totals.get(field) or 0.0) + value
    return totals


def _avg_metrics(
    metrics_by_name: dict[str, dict[str, float | None]],
    fields: tuple[str, ...],
) -> dict[str, float | None]:
    """Average per-instance ratio/percentage metrics into component totals.

    Rates (req/s, tok/s) are additive across replicas, but percentages and hit
    ratios are not — averaging keeps a component-level value within 0..100.
    """
    totals: dict[str, float | None] = {}
    for field in fields:
        values = [
            metrics[field]
            for metrics in metrics_by_name.values()
            if metrics.get(field) is not None
        ]
        totals[field] = (sum(values) / len(values)) if values else None
    return totals


def _cache_queries(matcher: str) -> dict[str, str]:
    """PromQL for GPU KV-cache usage% and prefix-cache hit rates (per pod).

    ``vllm:kv_cache_usage_perc`` is a 0..1 ratio (help text: "1 means 100
    percent"), so scale by 100. Prefix-cache hit rates are counter ratios over
    the same lookback window as the request/token rates; when there are no
    queries in the window the pod simply has no sample (reads as None).
    """
    return {
        "kv_cache_usage_perc": f'sum(vllm:kv_cache_usage_perc{matcher}) by (pod) * 100',
        "prefix_cache_hit_rate": (
            f'sum by (pod) (irate(vllm:prefix_cache_hits_total{matcher}[{RATE_WINDOW}]))'
            f' / sum by (pod) (irate(vllm:prefix_cache_queries_total{matcher}[{RATE_WINDOW}]))'
            f' * 100'
        ),
        "external_prefix_cache_hit_rate": (
            f'sum by (pod) (irate(vllm:external_prefix_cache_hits_total{matcher}[{RATE_WINDOW}]))'
            f' / sum by (pod) (irate(vllm:external_prefix_cache_queries_total{matcher}[{RATE_WINDOW}]))'
            f' * 100'
        ),
    }


async def _role_queries(
    client: httpx.AsyncClient,
    namespace: str,
    role: str,
    instance_names: list[str],
    decode_pods: list[str] | None = None,
) -> dict[str, dict[str, float | None]]:
    """Run a role's PromQL queries concurrently; return per-instance metrics.

    Keys are pod names (for prefill/decode) or the single EPP service name.
    ``decode_pods`` lets the prefill role source its request/token activity
    from the decode instances, whose counters observe prefill events (vLLM's
    prefill/decode disaggregation keeps the prefill pod's own counters at 0).
    """
    if role == "epp":
        matcher = f'{{namespace="{namespace}"}}'
        promqls = {
            "request_rate": f'sum(irate(llm_d_epp_request_total{matcher}[{RATE_WINDOW}]))',
            "success_request_rate": f'sum(irate(llm_d_epp_request_total{matcher}[{RATE_WINDOW}]))',
            "queue_length": f'sum(llm_d_epp_request_running{matcher})',
            "input_token_rate": (
                f'sum(irate(llm_d_epp_request_input_tokens_sum{matcher}[{RATE_WINDOW}]))'
            ),
            "output_token_rate": (
                f'sum(irate(llm_d_epp_request_output_tokens_sum{matcher}[{RATE_WINDOW}]))'
            ),
        }
        keys = list(promqls)
        results = await asyncio.gather(
            *(_query(client, promqls[key]) for key in keys)
        )
        name = instance_names[0] if instance_names else "epp"
        return {name: {key: _scalar(result) for key, result in zip(keys, results)}}

    pod_re = "|".join(instance_names)
    matcher = f'{{namespace="{namespace}", pod=~"{pod_re}"}}'
    if role == "prefill":
        # A prefill instance never "completes" a request in vLLM's prefill/decode
        # disaggregation, so its own request/token counters are all 0. The decode
        # instances observe prefill events (request_prefill_time_seconds_count and
        # prompt_tokens_total), so source the prefill stage's throughput from them.
        proxy_pods = decode_pods or instance_names
        proxy_re = "|".join(proxy_pods)
        proxy_matcher = f'{{namespace="{namespace}", pod=~"{proxy_re}"}}'
        request_promql = (
            f'sum(irate(vllm:request_prefill_time_seconds_count'
            f'{proxy_matcher}[{RATE_WINDOW}]))'
        )
        promqls = {
            "request_rate": request_promql,
            "success_request_rate": request_promql,
            "failed_request_rate": (
                f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
                f'pod=~"{pod_re}", finished_reason=~"{FAIL_REASONS}"}}[{FAIL_RATE_WINDOW}])) by (pod)'
            ),
            "queue_length": f'sum(vllm:num_requests_waiting{matcher}) by (pod)',
            "input_token_rate": (
                f'sum(irate(vllm:prompt_tokens_total{proxy_matcher}[{RATE_WINDOW}]))'
            ),
            "output_token_rate": (
                f'sum(irate(vllm:generation_tokens_total{matcher}[{RATE_WINDOW}])) by (pod)'
            ),
        }
        promqls.update(_cache_queries(matcher))
    else:
        promqls = {
            "request_rate": (
                f'sum(irate(vllm:request_success_total{matcher}[{RATE_WINDOW}])) by (pod)'
            ),
            "success_request_rate": (
                f'sum(irate(vllm:request_success_total{{namespace="{namespace}", '
                f'pod=~"{pod_re}", finished_reason=~"{SUCCESS_REASONS}"}}[{RATE_WINDOW}])) by (pod)'
            ),
            "failed_request_rate": (
                f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
                f'pod=~"{pod_re}", finished_reason=~"{FAIL_REASONS}"}}[{FAIL_RATE_WINDOW}])) by (pod)'
            ),
            "queue_length": f'sum(vllm:num_requests_waiting{matcher}) by (pod)',
            "input_token_rate": (
                f'sum(irate(vllm:prompt_tokens_total{matcher}[{RATE_WINDOW}])) by (pod)'
            ),
            "output_token_rate": (
                f'sum(irate(vllm:generation_tokens_total{matcher}[{RATE_WINDOW}])) by (pod)'
            ),
        }
        promqls.update(_cache_queries(matcher))
    keys = list(promqls)
    results = await asyncio.gather(*(_query(client, promqls[key]) for key in keys))
    by_pod: dict[str, dict[str, float | None]] = {}
    for key, result in zip(keys, results):
        for pod, value in _scalar_map(result, "pod").items():
            by_pod.setdefault(pod, {})[key] = value
    if role == "prefill":
        # request_rate / success_request_rate / input_token_rate are stage-level
        # scalars (observed via the decode pods), so attribute them to each
        # prefill instance rather than a decode pod name.
        for key in ("request_rate", "success_request_rate", "input_token_rate"):
            value = _scalar(results[keys.index(key)])
            for name in instance_names:
                by_pod.setdefault(name, {})[key] = value
    # Cache hit rates are counter ratios; when a pod has no prefix-cache
    # queries in the window the ratio is 0/0 (NaN -> no sample). Surface 0 so
    # the node still shows the metric instead of silently dropping it — a pod
    # with zero queries genuinely has zero hits.
    for metrics in by_pod.values():
        for field in ("prefix_cache_hit_rate", "external_prefix_cache_hit_rate"):
            metrics.setdefault(field, 0.0)
    return by_pod


async def _component_latency(
    client: httpx.AsyncClient, matcher: str
) -> float | None:
    """Average e2e request latency (ms) across a role's pods."""
    latency_sum, latency_count = await asyncio.gather(
        _query(
            client,
            f'sum(irate(vllm:e2e_request_latency_seconds_sum{matcher}[{RATE_WINDOW}]))',
        ),
        _query(
            client,
            f'sum(irate(vllm:e2e_request_latency_seconds_count{matcher}[{RATE_WINDOW}]))',
        ),
    )
    total = _scalar(latency_sum)
    count = _scalar(latency_count)
    if total is not None and count:
        return (total / count) * 1000
    return None


async def build_flow_map(cluster_id: str | None, run_id: str, case_id: str) -> FlowMapResponse:
    """Assemble the request-pipeline Flow Map for a deployment."""
    _, _, _, namespace, cluster_id = _deployment_target(cluster_id, run_id, case_id)
    local_port = await _prometheus_local_port(cluster_id)
    instances = await _discover_components(namespace, cluster_id)
    simulation = await _simulation_flow(run_id, case_id)

    components: list[FlowMapComponent] = []
    by_role: dict[str, FlowMapComponent] = {}

    present_roles = [role for role in FLOW_ORDER if instances[role]]
    metrics_by_role: dict[str, dict[str, dict[str, float | None]]] = {}
    process_time_by_role: dict[str, float | None] = {}
    if local_port is not None and present_roles:
        # One shared HTTP client (kept-alive connection) issues every PromQL
        # query concurrently, so the whole role set costs a single round-trip
        # rather than ~30 sequential requests.
        latency_roles = [role for role in present_roles if role != "epp" and instances[role]]
        async with httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{local_port}", timeout=5.0
        ) as client:
            metrics_task = asyncio.gather(
                *(
                    _role_queries(
                        client,
                        namespace,
                        role,
                        instances[role],
                        decode_pods=instances.get("decode") if role == "prefill" else None,
                    )
                    for role in present_roles
                )
            )
            latency_task = asyncio.gather(
                *(
                    _component_latency(
                        client,
                        f'{{namespace="{namespace}", pod=~"{pod_re}"}}',
                    )
                    for pod_re in (
                        "|".join(instances[role]) for role in latency_roles
                    )
                )
            )
            metrics_results, latency_results = await asyncio.gather(
                metrics_task, latency_task
            )
            metrics_by_role = dict(zip(present_roles, metrics_results))
            process_time_by_role = dict(zip(latency_roles, latency_results))

    for role in FLOW_ORDER:
        present = bool(instances[role])
        instance_objects: list[FlowMapInstance] = []
        metrics_by_name = metrics_by_role.get(role) or {}
        for name in instances[role]:
            metrics = metrics_by_name.get(name) or {}
            instance_objects.append(
                FlowMapInstance(
                    name=name,
                    request_rate=metrics.get("request_rate"),
                    success_request_rate=metrics.get("success_request_rate"),
                    failed_request_rate=metrics.get("failed_request_rate"),
                    input_token_rate=metrics.get("input_token_rate"),
                    output_token_rate=metrics.get("output_token_rate"),
                    queue_length=metrics.get("queue_length"),
                    kv_cache_usage_perc=metrics.get("kv_cache_usage_perc"),
                    prefix_cache_hit_rate=metrics.get("prefix_cache_hit_rate"),
                    external_prefix_cache_hit_rate=metrics.get("external_prefix_cache_hit_rate"),
                )
            )
        component = FlowMapComponent(
            role=role,
            label=COMPONENT_LABELS[role],
            present=present,
            instances=instance_objects,
        )
        if present and metrics_by_name:
            totals = _sum_metrics(metrics_by_name)
            component.request_rate = totals.get("request_rate")
            component.success_request_rate = totals.get("success_request_rate")
            component.failed_request_rate = totals.get("failed_request_rate")
            component.input_token_rate = totals.get("input_token_rate")
            component.output_token_rate = totals.get("output_token_rate")
            component.queue_length = totals.get("queue_length")
            component.process_time_ms = process_time_by_role.get(role)
            cache_totals = _avg_metrics(
                metrics_by_name,
                (
                    "kv_cache_usage_perc",
                    "prefix_cache_hit_rate",
                    "external_prefix_cache_hit_rate",
                ),
            )
            component.kv_cache_usage_perc = cache_totals.get("kv_cache_usage_perc")
            component.prefix_cache_hit_rate = cache_totals.get("prefix_cache_hit_rate")
            component.external_prefix_cache_hit_rate = cache_totals.get(
                "external_prefix_cache_hit_rate"
            )
        components.append(component)
        by_role[role] = component

    # Each stage reports its OWN measured rate. Requests are conserved down the
    # pipeline, but a request that fails at a stage must NOT be carried into
    # the next stage (it diverges out of the flow), so cloning the deepest
    # stage's rate onto upstream stages would mask both idle stages and real
    # per-stage failure deltas. The frontend draws success flow stage-to-stage
    # and branches each stage's failed_request_rate to a failure sink.

    chain = ["users"] + present_roles
    edges: list[FlowMapEdge] = []
    for source, target in zip(chain, chain[1:]):
        component = by_role[target]
        edges.append(
            FlowMapEdge(
                id=f"{source}->{target}",
                source=source,
                target=target,
                request_rate=component.request_rate,
                success_request_rate=component.success_request_rate,
                failed_request_rate=component.failed_request_rate,
                input_token_rate=component.input_token_rate,
                output_token_rate=component.output_token_rate,
            )
        )

    message: str | None = None
    if local_port is None:
        message = "Prometheus is not reachable; rates are unavailable."
    elif not present_roles:
        message = "No EPP, prefill, or decode components found in this namespace."

    return FlowMapResponse(
        run_id=run_id,
        case_id=case_id,
        namespace=namespace,
        prometheus_reachable=local_port is not None,
        message=message,
        components=components,
        edges=edges,
        simulation=simulation,
    )
