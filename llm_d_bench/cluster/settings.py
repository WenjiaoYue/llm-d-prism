"""Application settings for the cross-process Cluster session manager."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class ClusterSettings:
    session_directory: Path
    session_manager_url: str

    @classmethod
    def from_environment(cls) -> ClusterSettings:
        repository_root = Path(__file__).resolve().parents[2]
        session_directory = Path(
            os.environ.get("PRISM_CLUSTER_SESSION_DIR", repository_root / ".llm_d_bench/run_store/cluster_sessions")
        ).resolve()
        manager_url = os.environ.get("PRISM_CLUSTER_SESSION_API_URL")
        if not manager_url:
            bff_url = os.environ.get("PRISM_BFF_URL", "http://127.0.0.1:3103").rstrip("/")
            manager_url = f"{bff_url}/api/cluster-overview/sessions"
        return cls(session_directory, manager_url.rstrip("/"))


cluster_settings = ClusterSettings.from_environment()