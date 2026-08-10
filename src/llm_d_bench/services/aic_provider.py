"""Provider contract for AI Configurator candidate generation."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass(frozen=True)
class CandidateBatch:
    """Versioned candidates returned by a deterministic optimization provider."""

    candidates: list[dict[str, Any]]
    provider_name: str
    provider_version: str
    source_payload: dict[str, Any] = field(default_factory=dict)


class AICProvider(Protocol):
    """Generate normalized deployment candidates for one structured request."""

    async def generate(self, request: dict[str, Any]) -> CandidateBatch:
        """Return candidates without executing Kubernetes operations."""