"""Tests for the plain-Kubernetes vLLM baseline provider."""

from llm_d_bench.deploy.providers.baseline_vllm import BaselineVllmAdapter


def _base_overrides():
    return {
        "model": {"name": "Qwen/Qwen3-0.6B"},
        "decode": {"replicaCount": 2, "tensorParallelSize": 1},
        "runtime": {"image": "vllm/vllm-openai:latest"},
    }


def test_resources_name_the_modelserver_container_port():
    # The deployment's PodMonitor (monitoring/deployment/service.py) selects a
    # scrape endpoint by named port ("modelserver"), not targetPort, so an
    # unnamed containerPort silently drops the pod from Prometheus scraping
    # and leaves the profiling Flow Map with no traffic at all.
    parameters = BaselineVllmAdapter._parameters(_base_overrides())
    resources = BaselineVllmAdapter._resources(parameters)
    deployment = next(item for item in resources if item["kind"] == "Deployment")
    container = deployment["spec"]["template"]["spec"]["containers"][0]
    assert container["ports"] == [{"name": "modelserver", "containerPort": 8000}]
