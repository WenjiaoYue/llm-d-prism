"""Flow Map data assembly for deployment profiling.

Discovers a deployment's serving components (EPP / prefill / decode) from the
cluster and joins them with live Prometheus rates so the UI can render request
and token flow between hops, plus per-component queue depth.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging
import math
import re
import statistics
import time

import httpx

from llm_d_bench.monitoring.cluster_stack.service import (
    _PROMETHEUS_PORT,
    _find_service,
    _service_name,
    _service_port,
)
from llm_d_bench.monitoring.deployment.service import (
    CENTRAL_NAMESPACE,
    _deployment_target,
    _discover_epp_service,
)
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
)

logger = logging.getLogger(__name__)

COMPONENT_LABELS = {
    "epp": "Endpoint Picker (EPP)",
    "prefill": "Prefill",
    "decode": "Decode",
}
FLOW_ORDER = ["epp", "prefill", "decode"]
# PromQL lookback range, derived from the deployment monitors' scrape interval
# (monitoring/deployment/service.py SCRAPE_INTERVAL = 5s). ``irate``/``rate`` need at least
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


async def _query_range(
    client: httpx.AsyncClient,
    promql: str,
    start: str,
    end: str,
    step_seconds: int,
) -> list[dict]:
    """Execute a Prometheus range query and return its matrix result."""
    try:
        response = await client.get(
            "/api/v1/query_range",
            params={"query": promql, "start": start, "end": end, "step": step_seconds},
        )
        response.raise_for_status()
        payload = response.json()
    except (httpx.HTTPError, ValueError):
        return []
    if payload.get("status") != "success":
        return []
    return (payload.get("data") or {}).get("result") or []


def _iso_timestamp(value: str) -> datetime:
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _range_points(results: list[dict]) -> dict[float, float]:
    """Sum finite samples across every series at each timestamp."""
    points: dict[float, float] = {}
    for entry in results:
        for sample in entry.get("values") or []:
            if len(sample) < 2:
                continue
            try:
                timestamp, number = float(sample[0]), float(sample[1])
            except (TypeError, ValueError):
                continue
            if math.isnan(number) or math.isinf(number):
                continue
            points[timestamp] = points.get(timestamp, 0.0) + number
    return points


def _summary(values: list[float]) -> dict[str, float] | None:
    if not values:
        return None
    ordered = sorted(values)

    def percentile(fraction: float) -> float:
        index = min(len(ordered) - 1, max(0, math.ceil(fraction * len(ordered)) - 1))
        return ordered[index]

    return {
        "mean": statistics.fmean(ordered),
        "p50": percentile(0.50),
        "p95": percentile(0.95),
        "p99": percentile(0.99),
        "max": ordered[-1],
    }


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


# Prometheus matches with RE2, which rejects escapes it has no meaning for
# (notably "\-", which re.escape emits). Escape only the true metacharacters;
# "-" is not one outside a character class.
_RE2_META = re.compile(r"([\\.+*?()|\[\]{}^$])")


def _re2_escape(value: str) -> str:
    return _RE2_META.sub(r"\\\1", value)


def _epp_phase_queries(
    namespace: str,
    role_instances: dict[str, list[str]],
) -> dict[str, str]:
    """PromQL splitting the EPP's in-flight requests across pipeline phases.

    The EPP publishes no per-phase in-flight counter: llm_d_epp_request_running
    carries only fairness_id/priority/model_name, and its one endpoint-labelled
    gauge (llm_d_epp_per_endpoint_queue_size) mirrors the servers' *waiting*
    queues, which sit at zero whenever the pipeline keeps up — it says nothing
    about which phase the work is in. Counting each role's own waiting plus
    running gauges does, and in steady state the two sum to request_running
    exactly. They come from the model servers rather than the EPP, so a scrape
    landing mid-ramp can leave the parts briefly out of step with the total;
    the values are reported as observed rather than rescaled to fit.
    """
    promqls: dict[str, str] = {}
    for role, key in (("prefill", "prefill_inflight"), ("decode", "decode_inflight")):
        pods = role_instances.get(role) or []
        if not pods:
            continue
        pod_re = "|".join(_re2_escape(pod) for pod in pods)
        matcher = f'{{namespace="{namespace}", pod=~"{pod_re}"}}'
        promqls[key] = (
            f"sum(vllm:num_requests_waiting{matcher})"
            f" + sum(vllm:num_requests_running{matcher})"
        )
    return promqls


async def _role_queries(
    client: httpx.AsyncClient,
    namespace: str,
    role: str,
    instance_names: list[str],
    role_instances: dict[str, list[str]] | None = None,
) -> dict[str, dict[str, float | None]]:
    """Run a role's PromQL queries concurrently; return per-instance metrics.

    Keys are pod names (for prefill/decode) or the single EPP service name.
    Each role is queried against its own pods only, so a node's metrics always
    reflect that pod's own observed activity.
    """
    if role == "epp":
        matcher = f'{{namespace="{namespace}"}}'
        _epp_rate = f'sum(irate(llm_d_epp_request_total{matcher}[{RATE_WINDOW}]))'
        promqls = {
            # The EPP is a pass-through router, not a queueing stage: it holds
            # no admission buffer of its own (its only queue gauges,
            # llm_d_epp_average_queue_size / _per_endpoint_queue_size, are its
            # *view of the model servers'* queues, labelled by
            # model_server_endpoint) and dispatches every request downstream
            # immediately. llm_d_epp_request_total is incremented on receipt,
            # so arrival == throughput == outflow and all three intentionally
            # share one query. That is why the users -> epp and epp -> prefill
            # hops always carry the same rate; it is conservation, not a bug.
            "request_rate": _epp_rate,
            "arrival_request_rate": _epp_rate,
            "success_request_rate": _epp_rate,
            # In-flight (dispatched, still streaming), NOT queued-and-waiting.
            "queue_length": f'sum(llm_d_epp_request_running{matcher})',
            # Which phase that in-flight work is in (see _epp_phase_queries).
            **_epp_phase_queries(namespace, role_instances or {}),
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

    pod_re = "|".join(_re2_escape(pod) for pod in instance_names)
    matcher = f'{{namespace="{namespace}", pod=~"{pod_re}"}}'
    promqls = {
        "request_rate": (
            f'sum(irate(vllm:request_success_total{matcher}[{RATE_WINDOW}])) by (pod)'
        ),
        # vLLM only exposes a *completion* counter (request_success_total), not
        # an arrival counter. Reconstruct the true ingress via flow
        # conservation: arrival = outflow (all finished_reason) + the rate of
        # change of in-flight depth (waiting + running). The derivative terms
        # capture a burst the instant it lands in the queue, even before any
        # request completes — this is what makes users -> stage exceed
        # stage -> output while the queue absorbs a burst.
        "arrival_request_rate": (
            f'sum by (pod) (irate(vllm:request_success_total{matcher}[{RATE_WINDOW}]))'
            f' + sum by (pod) (deriv(vllm:num_requests_waiting{matcher}[{RATE_WINDOW}]))'
            f' + sum by (pod) (deriv(vllm:num_requests_running{matcher}[{RATE_WINDOW}]))'
        ),
        "success_request_rate": (
            f'sum(irate(vllm:request_success_total{{namespace="{namespace}", '
            f'pod=~"{pod_re}", finished_reason=~"{SUCCESS_REASONS}"}}[{RATE_WINDOW}])) by (pod)'
        ),
        "failed_request_rate": (
            f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
            f'pod=~"{pod_re}", finished_reason=~"{FAIL_REASONS}"}}[{FAIL_RATE_WINDOW}])) by (pod)'
        ),
        "client_timeout_rate": (
            f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
            f'pod=~"{pod_re}", finished_reason="abort"}}[{FAIL_RATE_WINDOW}])) by (pod)'
        ),
        "backend_error_rate": (
            f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
            f'pod=~"{pod_re}", finished_reason="error"}}[{FAIL_RATE_WINDOW}])) by (pod)'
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
    # Cache hit rates are counter ratios; when a pod has no prefix-cache
    # queries in the window the ratio is 0/0 (NaN -> no sample). Surface 0 so
    # the node still shows the metric instead of silently dropping it — a pod
    # with zero queries genuinely has zero hits.
    for metrics in by_pod.values():
        for field in ("prefix_cache_hit_rate", "external_prefix_cache_hit_rate"):
            if metrics.get(field) is None:
                metrics[field] = 0.0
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


async def wait_for_deployment_metrics(
    execution_id: str,
    cluster_id: str | None = None,
    timeout_seconds: float = 20.0,
) -> bool:
    """Wait until Prometheus has scraped at least one deployment target."""
    _context, namespace, cluster_id = _deployment_target(execution_id, cluster_id)
    local_port = await _prometheus_local_port(cluster_id)
    if local_port is None:
        return False
    deadline = time.monotonic() + timeout_seconds
    async with httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{local_port}", timeout=5.0
    ) as client:
        while True:
            if _scalar(await _query(client, f'count(up{{namespace="{namespace}"}})')):
                return True
            if time.monotonic() >= deadline:
                return False
            await asyncio.sleep(min(2.5, max(0.0, deadline - time.monotonic())))


async def collect_benchmark_observability(
    execution_id: str,
    start: str,
    end: str,
    cluster_id: str | None = None,
) -> dict:
    """Collect deployment runtime metrics over an exact benchmark traffic window."""
    _context, namespace, cluster_id = _deployment_target(execution_id, cluster_id)
    started = _iso_timestamp(start)
    finished = _iso_timestamp(end)
    duration_seconds = max(1.0, (finished - started).total_seconds())
    step_seconds = max(5, math.ceil(duration_seconds / 240))
    local_port = await _prometheus_local_port(cluster_id)
    if local_port is None:
        return {
            "status": "unavailable",
            "reason": "Prometheus is not reachable",
            "window": {"start": start, "end": end},
            "series": [],
            "summary": {},
        }

    matcher = f'{{namespace="{namespace}"}}'
    queries = {
        "request_rate_rps": f'sum(rate(vllm:request_success_total{matcher}[30s]))',
        "input_token_rate_tps": f'sum(rate(vllm:prompt_tokens_total{matcher}[30s]))',
        "output_token_rate_tps": f'sum(rate(vllm:generation_tokens_total{matcher}[30s]))',
        "queue_depth": f'sum(vllm:num_requests_waiting{matcher})',
        "running_requests": f'sum(vllm:num_requests_running{matcher})',
        "kv_cache_usage_percent": f'avg(vllm:kv_cache_usage_perc{matcher}) * 100',
        "prefix_cache_hit_percent": (
            f'sum(rate(vllm:prefix_cache_hits_total{matcher}[30s]))'
            f' / sum(rate(vllm:prefix_cache_queries_total{matcher}[30s])) * 100'
        ),
        "external_prefix_cache_hit_percent": (
            f'sum(rate(vllm:external_prefix_cache_hits_total{matcher}[30s]))'
            f' / sum(rate(vllm:external_prefix_cache_queries_total{matcher}[30s])) * 100'
        ),
        "epp_inflight_requests": f'sum(llm_d_epp_request_running{matcher})',
        "failed_request_rate_rps": (
            f'sum(rate(vllm:request_success_total{{namespace="{namespace}", '
            f'finished_reason=~"{FAIL_REASONS}"}}[30s]))'
        ),
    }
    async with httpx.AsyncClient(
        base_url=f"http://127.0.0.1:{local_port}", timeout=10.0
    ) as client:
        results = await asyncio.gather(
            *(_query_range(client, query, start, end, step_seconds) for query in queries.values())
        )

    values_by_metric = {
        key: _range_points(result) for key, result in zip(queries, results)
    }
    timestamps = sorted({timestamp for points in values_by_metric.values() for timestamp in points})
    series = [
        {
            "timestamp": datetime.fromtimestamp(timestamp, timezone.utc).isoformat().replace("+00:00", "Z"),
            **{
                key: points[timestamp]
                for key, points in values_by_metric.items()
                if timestamp in points
            },
        }
        for timestamp in timestamps
    ]
    summary = {
        key: stats
        for key, points in values_by_metric.items()
        if (stats := _summary(list(points.values()))) is not None
    }
    return {
        "status": "available" if series else "empty",
        "reason": None if series else "Prometheus returned no samples for the benchmark window",
        "source": "prometheus",
        "namespace": namespace,
        "window": {"start": start, "end": end},
        "step_seconds": step_seconds,
        "series": series,
        "summary": summary,
    }


async def build_flow_map(execution_id: str, cluster_id: str | None = None) -> FlowMapResponse:
    """Assemble the request-pipeline Flow Map for a deployment execution."""
    _context, namespace, cluster_id = _deployment_target(execution_id, cluster_id)
    local_port = await _prometheus_local_port(cluster_id)
    instances = await _discover_components(namespace, cluster_id)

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
                        instances,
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
                    arrival_request_rate=metrics.get("arrival_request_rate"),
                    success_request_rate=metrics.get("success_request_rate"),
                    failed_request_rate=metrics.get("failed_request_rate"),
                    client_timeout_rate=metrics.get("client_timeout_rate"),
                    backend_error_rate=metrics.get("backend_error_rate"),
                    input_token_rate=metrics.get("input_token_rate"),
                    output_token_rate=metrics.get("output_token_rate"),
                    queue_length=metrics.get("queue_length"),
                    prefill_inflight=metrics.get("prefill_inflight"),
                    decode_inflight=metrics.get("decode_inflight"),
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
            component.arrival_request_rate = totals.get("arrival_request_rate")
            component.success_request_rate = totals.get("success_request_rate")
            component.failed_request_rate = totals.get("failed_request_rate")
            component.client_timeout_rate = totals.get("client_timeout_rate")
            component.backend_error_rate = totals.get("backend_error_rate")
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
        execution_id=execution_id,
        namespace=namespace,
        prometheus_reachable=local_port is not None,
        message=message,
        components=components,
        edges=edges,
    )
