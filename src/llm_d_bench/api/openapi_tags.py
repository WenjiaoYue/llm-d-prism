"""Stable OpenAPI metadata and tag definitions for API contract baselines."""

API_TITLE = "llm-d-bench API"
API_VERSION = "0.1.0"
API_DESCRIPTION = "Control-plane API for benchmark orchestration and optimization workflows."

OPENAPI_TAGS = [
    {
        "name": "system",
        "description": "Health checks and runtime diagnostics.",
    },
    {
        "name": "benchmark",
        "description": "Benchmark and suite execution endpoints.",
    },
    {
        "name": "search",
        "description": "Search and candidate generation workflows.",
    },
    {
        "name": "deployment",
        "description": "Deployment lifecycle and execution controls.",
    },
    {
        "name": "runs",
        "description": "Unified run lifecycle and durable state APIs.",
    },
    {
        "name": "legacy",
        "description": "Legacy routes pending full contract alignment.",
    },
]
