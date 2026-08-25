"""Application settings for the Cluster session manager and overview service."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

_DATA_DIRECTORY_DEFAULT = Path("~/.cache/llm-d-bench/data/cluster").expanduser()


@dataclass(frozen=True)
class ClusterSettings:
    session_directory: Path
    namespace_prefix: str
    data_directory: Path

    @property
    def clusters_directory(self) -> Path:
        return self.data_directory / "clusters"

    @classmethod
    def from_environment(cls) -> ClusterSettings:
        data_directory = Path(
            os.environ.get("LLM_D_BENCH_DATA_DIR", str(_DATA_DIRECTORY_DEFAULT))
        ).resolve()
        session_directory = Path(
            os.environ.get("PRISM_CLUSTER_SESSION_DIR", str(data_directory / "cluster_sessions"))
        ).resolve()
        namespace_prefix = os.environ.get("PRISM_CLUSTER_NAMESPACE_PREFIX", "llm-d-bench-")
        return cls(session_directory, namespace_prefix, data_directory)


cluster_settings = ClusterSettings.from_environment()