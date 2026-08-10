"""Server-owned, versioned workload definitions for Evaluate."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from typing import Any


class WorkloadCatalogError(ValueError):
    """Raised when a workload identity or version is absent from the Catalog."""


@dataclass(frozen=True)
class WorkloadDefinition:
    """One immutable workload profile represented by its id and version."""

    workload_id: str
    version: str
    name: str
    description: str
    snapshot: dict[str, Any]

    def as_dict(self) -> dict[str, Any]:
        return {
            "workload_id": self.workload_id,
            "version": self.version,
            "name": self.name,
            "description": self.description,
            "workload": deepcopy(self.snapshot),
        }


class WorkloadCatalog:
    """Resolve only registered workload definitions and return defensive copies."""

    def __init__(self, definitions: list[WorkloadDefinition] | None = None) -> None:
        registered = definitions or standard_workloads()
        self._definitions = {
            (definition.workload_id, definition.version): definition for definition in registered
        }

    def list_definitions(self) -> list[WorkloadDefinition]:
        return list(self._definitions.values())

    def resolve(self, workload_id: str, version: str) -> dict[str, Any]:
        definition = self._definitions.get((workload_id, version))
        if definition is None:
            available_versions = sorted(
                item.version for item in self._definitions.values() if item.workload_id == workload_id
            )
            if available_versions:
                available = ", ".join(available_versions)
                raise WorkloadCatalogError(
                    f"workload version '{workload_id}@{version}' is not registered; available: {available}"
                )
            raise WorkloadCatalogError(f"workload '{workload_id}' is not registered")
        return deepcopy(definition.snapshot)


def standard_workloads() -> list[WorkloadDefinition]:
    """Return fixtures spanning the supported workload-shape categories."""
    profiles = [
        ("interactive-short", "Interactive short", 128, 32, 1, 60, "interactive"),
        ("batch-throughput", "Batch throughput", 1024, 256, 4, 300, "batch"),
        ("long-context", "Long context", 8192, 128, 1, 300, "long-context"),
        ("burst", "Burst traffic", 512, 64, 16, 60, "burst"),
        ("long-output", "Long output", 256, 2048, 1, 300, "long-output"),
        ("multi-turn", "Multi-turn chat", 768, 128, 2, 180, "multi-turn"),
        ("prefill-heavy", "Prefill heavy", 4096, 64, 2, 300, "prefill-heavy"),
        ("decode-heavy", "Decode heavy", 128, 1024, 2, 300, "decode-heavy"),
    ]
    return [
        WorkloadDefinition(
            workload_id=workload_id,
            version="v1",
            name=name,
            description=f"Standard {category} workload profile.",
            snapshot={
                "workload_id": workload_id,
                "version": "v1",
                "avg_input_tokens": input_tokens,
                "avg_output_tokens": output_tokens,
                "qps": qps,
                "duration_seconds": duration,
                "workload_category": category,
            },
        )
        for workload_id, name, input_tokens, output_tokens, qps, duration, category in profiles
    ]
