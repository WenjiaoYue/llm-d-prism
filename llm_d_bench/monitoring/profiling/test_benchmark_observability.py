"""Tests for benchmark-window Prometheus observability."""

from datetime import datetime, timezone

import pytest

from llm_d_bench.monitoring.profiling import service


def test_range_points_sum_series_and_summary_percentiles():
    points = service._range_points(
        [
            {"values": [[10, "1.5"], [20, "2.5"], [30, "NaN"]]},
            {"values": [[10, "3.5"], [20, "4.5"]]},
        ]
    )

    assert points == {10.0: 5.0, 20.0: 7.0}
    assert service._summary(list(points.values())) == {
        "mean": 6.0,
        "p50": 5.0,
        "p95": 7.0,
        "p99": 7.0,
        "max": 7.0,
    }


@pytest.mark.asyncio
async def test_collect_benchmark_observability_builds_aligned_series(monkeypatch):
    monkeypatch.setattr(
        service,
        "_deployment_target",
        lambda execution_id, cluster_id: (object(), "benchmark-ns", "cluster-1"),
    )

    async def fake_port(_cluster_id):
        return 19090

    async def fake_query_range(_client, promql, _start, _end, _step):
        if "external_prefix_cache_hits_total" in promql:
            value = "25"
        elif "prefix_cache_hits_total" in promql:
            value = "80"
        else:
            value = "75" if "kv_cache_usage" in promql else "4"
        return [{"metric": {}, "values": [[1000, value], [1005, value]]}]

    monkeypatch.setattr(service, "_prometheus_local_port", fake_port)
    monkeypatch.setattr(service, "_query_range", fake_query_range)

    result = await service.collect_benchmark_observability(
        "execution-1",
        "2026-09-02T10:00:00Z",
        "2026-09-02T10:01:00Z",
    )

    assert result["status"] == "available"
    assert result["namespace"] == "benchmark-ns"
    assert len(result["series"]) == 2
    assert result["series"][0]["kv_cache_usage_percent"] == 75.0
    assert result["series"][0]["prefix_cache_hit_percent"] == 80.0
    assert result["series"][0]["external_prefix_cache_hit_percent"] == 25.0
    assert result["summary"]["external_prefix_cache_hit_percent"]["mean"] == 25.0
    assert result["summary"]["queue_depth"]["p99"] == 4.0
    assert result["per_pod"][0]["request_rate_rps"]["mean"] == 4.0
    assert result["per_endpoint"][0]["inflight_token_load"]["mean"] == 4.0
    assert result["derived"]["token_load_cv"] == 0.0
    assert result["derived"]["request_destination_distribution"][0]["percent"] == 100.0
    assert result["derived"]["avoided_prefill_ratio"] == 100.0
    assert result["router"]["scheduler_latency_p95_ms"]["mean"] == 4.0
    assert datetime.fromisoformat(
        result["series"][0]["timestamp"].replace("Z", "+00:00")
    ).tzinfo == timezone.utc


@pytest.mark.asyncio
async def test_collect_benchmark_observability_reports_missing_prometheus(monkeypatch):
    monkeypatch.setattr(
        service,
        "_deployment_target",
        lambda execution_id, cluster_id: (object(), "benchmark-ns", "cluster-1"),
    )

    async def fake_port(_cluster_id):
        return None

    monkeypatch.setattr(service, "_prometheus_local_port", fake_port)

    result = await service.collect_benchmark_observability(
        "execution-1",
        "2026-09-02T10:00:00Z",
        "2026-09-02T10:01:00Z",
    )

    assert result["status"] == "unavailable"
    assert result["series"] == []
