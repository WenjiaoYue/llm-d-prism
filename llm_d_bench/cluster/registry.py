"""Durable cluster registry for uploaded kubeconfigs.

Each managed cluster is persisted as a JSON metadata file plus a private
kubeconfig file under ``<data_directory>/clusters``.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from uuid import uuid4

from llm_d_bench.cluster.errors import ClusterOverviewError
from llm_d_bench.cluster.settings import cluster_settings

_lock = Lock()


@dataclass(frozen=True)
class Cluster:
    id: str
    name: str
    description: str
    created_at: str

    def to_dict(self) -> dict[str, str]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "createdAt": self.created_at,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Cluster":
        return cls(
            id=str(data.get("id") or ""),
            name=str(data.get("name") or ""),
            description=str(data.get("description") or ""),
            created_at=str(data.get("created_at") or ""),
        )


def _ensure_directories() -> None:
    cluster_settings.clusters_directory.mkdir(parents=True, exist_ok=True, mode=0o700)


def metadata_path(cluster_id: str) -> Path:
    return cluster_settings.clusters_directory / f"{cluster_id}.json"


def kubeconfig_path(cluster_id: str) -> Path:
    return cluster_settings.clusters_directory / f"{cluster_id}.kubeconfig"


def _new_cluster_id() -> str:
    """Generate a short collision-free cluster identifier."""
    while True:
        candidate = uuid4().hex[:8]
        if not metadata_path(candidate).is_file():
            return candidate


def list_clusters() -> list[Cluster]:
    _ensure_directories()
    clusters: list[Cluster] = []
    for path in cluster_settings.clusters_directory.glob("*.json"):
        try:
            data = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and data.get("id"):
            clusters.append(Cluster.from_dict(data))
    clusters.sort(key=lambda cluster: cluster.created_at)
    return clusters


def get_cluster(cluster_id: str) -> Cluster | None:
    path = metadata_path(cluster_id)
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or not data.get("id"):
        return None
    return Cluster.from_dict(data)


def require_cluster(cluster_id: str) -> Cluster:
    cluster = get_cluster(cluster_id)
    if cluster is None:
        raise ClusterOverviewError("Unknown cluster", status_code=404, code="cluster_not_found")
    return cluster


def create_cluster(name: str, description: str, kubeconfig_text: str) -> Cluster:
    with _lock:
        _ensure_directories()
        cluster_id = _new_cluster_id()
        created_at = datetime.now(UTC).isoformat()
        metadata = {
            "id": cluster_id,
            "name": name,
            "description": description,
            "created_at": created_at,
        }
        metadata_path(cluster_id).write_text(json.dumps(metadata, indent=2) + "\n")
        config_path = kubeconfig_path(cluster_id)
        config_path.write_text(kubeconfig_text)
        os.chmod(config_path, 0o600)
        return Cluster.from_dict(metadata)


def read_kubeconfig(cluster_id: str) -> str | None:
    path = kubeconfig_path(cluster_id)
    try:
        return path.read_text()
    except OSError:
        return None


def delete_cluster(cluster_id: str) -> bool:
    """Remove a cluster's metadata and kubeconfig files, if present."""
    with _lock:
        metadata = metadata_path(cluster_id)
        config = kubeconfig_path(cluster_id)
        removed = False
        if metadata.is_file():
            metadata.unlink(missing_ok=True)
            removed = True
        if config.is_file():
            config.unlink(missing_ok=True)
            removed = True
        return removed
