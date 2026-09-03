"""Stable deployment provider capabilities shared by Configuration and Evaluate."""

from __future__ import annotations

# `supports_kubernetes_service_baseline` declares whether a provider's `deploy()`/`readiness()`
# populates `execution["baseline_endpoint_url"]` (a second, routing-bypassing endpoint on the
# same already-warmed pods -- see `DeploymentEndpoint.baseline_url` in deploy/contracts.py).
# Evaluate reads this flag instead of hardcoding a guide id, so any future provider that adds a
# baseline endpoint automatically gets the "kubernetes-service" comparison offered/enforced --
# no changes needed in Evaluate's router or the Prism UI.
_PROVIDER_CAPABILITIES = {
    "optimized-baseline": {
        "label": "Optimized baseline",
        "variants": [],
        "accelerators": ["xpu"],
        "model_servers": ["vllm"],
        "supports_pd": False,
        "supports_kubernetes_service_baseline": False,
    },
    "pd-disaggregation": {
        "label": "Prefill/decode disaggregation",
        "variants": ["vllm", "vllm-rdma"],
        "accelerators": ["xpu"],
        "model_servers": ["vllm", "vllm-rdma"],
        "supports_pd": True,
        "supports_kubernetes_service_baseline": False,
    },
    "tiered-prefix-cache": {
        "label": "Tiered prefix cache",
        "variants": ["base", "native/cpu/base", "lmcache-connector/cpu/base"],
        "variant_labels": {
            "base": "HBM-only",
            "native/cpu/base": "Native CPU offload",
            "lmcache-connector/cpu/base": "LMCache CPU offload",
        },
        "variant_description": (
            "Each selected deployment overlay becomes an independent configuration and is "
            "evaluated with the same workload."
        ),
        "accelerators": ["xpu"],
        "model_servers": ["vllm"],
        "supports_pd": False,
        "supports_kubernetes_service_baseline": False,
    },
    "precise-prefix-cache-routing": {
        "label": "Precise prefix-cache routing",
        "variants": [],
        "accelerators": ["xpu"],
        "model_servers": ["vllm"],
        "supports_pd": False,
        "supports_kubernetes_service_baseline": True,
    },
}


def deployment_capabilities() -> list[dict]:
    return [
        {"id": provider, "supported": True, **metadata}
        for provider, metadata in _PROVIDER_CAPABILITIES.items()
    ]


def provider_capability(provider: str) -> dict | None:
    capability = _PROVIDER_CAPABILITIES.get(provider)
    return None if capability is None else {"id": provider, "supported": True, **capability}
