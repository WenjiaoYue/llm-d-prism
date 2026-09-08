"""Regression tests for `_readiness_is_transient`.

A brief inability to reach the cluster's control plane (connection refused,
DNS/dial errors, timeouts, ...) says nothing about whether the workload itself
is healthy. These reasons must be classified as transient so a momentary
network blip doesn't permanently flip a healthy deployment to `failed`.
"""

import pytest

from llm_d_bench.deploy.service import _readiness_is_transient


@pytest.mark.parametrize(
    "reason",
    [
        "The connection to the server 10.112.110.140:33481 was refused - did you specify the right host or port?",
        "dial tcp 10.0.0.1:6443: connect: connection refused",
        "Unable to connect to the server: net/http: TLS handshake timeout",
        "Unable to connect to the server: dial tcp: lookup api.cluster: no such host",
        "read: connection reset by peer",
        "no route to host",
        "context deadline exceeded",
        "kubectl command timed out",
        "helm command timed out",
        "endpoint smoke test timed out",
    ],
)
def test_connectivity_and_timeout_reasons_are_transient(reason):
    assert _readiness_is_transient([reason]) is True


@pytest.mark.parametrize(
    "reason",
    [
        "pod modelserver-0 is in CrashLoopBackOff",
        "0/1 nodes are available: insufficient nvidia.com/gpu",
        "ImagePullBackOff: repository does not exist",
    ],
)
def test_workload_failure_reasons_are_not_transient(reason):
    assert _readiness_is_transient([reason]) is False


def test_empty_reasons_are_not_transient():
    assert _readiness_is_transient([]) is False
