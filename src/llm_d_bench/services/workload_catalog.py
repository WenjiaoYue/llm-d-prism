"""Server-owned, versioned workload definitions for Evaluate."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any

import yaml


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

    @classmethod
    def from_inference_perf_profiles(cls, profile_root: Path) -> WorkloadCatalog:
        """Build a read-only Catalog from the approved upstream profile directory."""
        root = profile_root.resolve()
        if not root.is_dir():
            raise WorkloadCatalogError(f"inference-perf profile directory is unavailable: {root}")
        definitions = [_profile_definition(profile, root) for profile in sorted(root.glob("*.yaml*"))]
        if not definitions:
            raise WorkloadCatalogError(f"inference-perf profile directory has no YAML profiles: {root}")
        return cls(definitions)


def _profile_definition(profile_path: Path, profile_root: Path) -> WorkloadDefinition:
    raw = profile_path.read_bytes()
    try:
        profile = yaml.safe_load(raw) or {}
    except yaml.YAMLError as error:
        raise WorkloadCatalogError(f"invalid inference-perf profile: {profile_path.name}") from error
    if not isinstance(profile, dict):
        raise WorkloadCatalogError(f"inference-perf profile must be an object: {profile_path.name}")

    workload_id = profile_path.name.removesuffix(".in").removesuffix(".yaml")
    stages = _profile_stages(profile.get("load"))
    input_tokens, output_tokens = _profile_token_means(profile.get("data"))
    profile_file = profile_path.relative_to(profile_root).name.removesuffix(".in")
    content_hash = sha256(raw).hexdigest()
    return WorkloadDefinition(
        workload_id=workload_id,
        version=f"upstream-{content_hash[:12]}",
        name=workload_id.replace("_", " ").replace("-", " ").title(),
        description=f"Upstream inference-perf profile: {profile_file}",
        snapshot={
            "workload_id": workload_id,
            "profile_file": profile_file,
            "profile_content_hash": content_hash,
            "load_type": profile.get("load", {}).get("type", "unknown"),
            "api_type": profile.get("api", {}).get("type", "completion"),
            "streaming": bool(profile.get("api", {}).get("streaming", False)),
            "stages": stages,
            "qps": stages[0]["rate"] if stages else 0,
            "peak_qps": max((stage["rate"] for stage in stages), default=0),
            "duration_seconds": sum(stage["duration_seconds"] for stage in stages),
            "avg_input_tokens": input_tokens,
            "avg_output_tokens": output_tokens,
        },
    )


def _profile_stages(load: Any) -> list[dict[str, float]]:
    if not isinstance(load, dict) or not isinstance(load.get("stages"), list):
        return []
    stages = []
    for stage in load["stages"]:
        if not isinstance(stage, dict) or not isinstance(stage.get("rate"), (int, float)):
            continue
        duration = stage.get("duration", 0)
        if not isinstance(duration, (int, float)):
            continue
        stages.append({"rate": float(stage["rate"]), "duration_seconds": float(duration)})
    return stages


def _profile_token_means(data: Any) -> tuple[int, int]:
    if not isinstance(data, dict):
        return 0, 0
    if data.get("type") == "random":
        return _distribution_mean(data.get("input_distribution")), _distribution_mean(data.get("output_distribution"))
    shared_prefix = data.get("shared_prefix")
    if isinstance(shared_prefix, dict):
        input_tokens = _integer(shared_prefix.get("system_prompt_len")) + _integer(shared_prefix.get("question_len"))
        return input_tokens, _integer(shared_prefix.get("output_len"))
    return 0, 0


def _distribution_mean(distribution: Any) -> int:
    return _integer(distribution.get("mean")) if isinstance(distribution, dict) else 0


def _integer(value: Any) -> int:
    return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0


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
