"""ASGI entry point for the sandbox-owned control plane."""

from llm_d_bench.api import create_app
from llm_d_bench.services.runtime_composition import build_runtime_from_environment


def _create_default_app():
    composed = build_runtime_from_environment()
    if composed is None:
        return create_app()
    suite_runtime, guide_catalog = composed
    return create_app(suite_runtime=suite_runtime, guide_catalog=guide_catalog)


app = _create_default_app()
