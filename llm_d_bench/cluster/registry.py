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
from typing import Any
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
    # Proxy settings for this cluster. ``mode="auto"`` means "let the system
    # figure it out" -- today (no auto-detection implemented yet) that falls
    # back to whatever proxy env vars the Prism backend process itself sees,
    # same as pre-wizard behavior; ``mode="custom"`` means the three values
    # below are used verbatim regardless of the backend process environment.
    # See specs/changes/cluster-creation-wizard-design.md section 4.2.
    proxy_mode: str = "auto"
    http_proxy: str | None = None
    https_proxy: str | None = None
    no_proxy: str | None = None
    llm_d_ref: str | None = None
    llm_d_benchmark_ref: str | None = None
    # Filesystem path of the downloaded llm-d / llm-d-benchmark checkout
    # matching llm_d_ref/llm_d_benchmark_ref above, once the wizard's
    # Software Versions step has actually fetched it (see
    # llm_d_bench.cluster.repo_downloads). None until a download completes.
    llm_d_repo_path: str | None = None
    llm_d_benchmark_repo_path: str | None = None
    # True while the cluster is still being assembled by the multi-step
    # creation wizard: it is hidden from list_clusters() by default (and
    # from every UI that renders the cluster list) until the wizard's final
    # "Finish" step flips this to False. This is what keeps the wizard from
    # appearing to have "saved" a cluster before the user actually finishes
    # it -- if the wizard is cancelled early, the caller deletes the draft
    # record instead of leaving a half-configured cluster visible.
    draft: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "createdAt": self.created_at,
            "proxy": {
                "mode": self.proxy_mode,
                "httpProxy": self.http_proxy,
                "httpsProxy": self.https_proxy,
                "noProxy": self.no_proxy,
            },
            "llmDRef": self.llm_d_ref,
            "llmDBenchmarkRef": self.llm_d_benchmark_ref,
            "llmDRepoPath": self.llm_d_repo_path,
            "llmDBenchmarkRepoPath": self.llm_d_benchmark_repo_path,
            "draft": self.draft,
        }

    @classmethod
    def from_dict(cls, data: dict) -> "Cluster":
        proxy = data.get("proxy") if isinstance(data.get("proxy"), dict) else {}
        mode = str(proxy.get("mode") or "auto")
        if mode not in ("auto", "custom"):
            mode = "auto"
        return cls(
            id=str(data.get("id") or ""),
            name=str(data.get("name") or ""),
            description=str(data.get("description") or ""),
            created_at=str(data.get("created_at") or ""),
            proxy_mode=mode,
            http_proxy=(proxy.get("httpProxy") or None),
            https_proxy=(proxy.get("httpsProxy") or None),
            no_proxy=(proxy.get("noProxy") or None),
            llm_d_ref=str(data.get("llmDRef")) if data.get("llmDRef") else None,
            llm_d_benchmark_ref=str(data.get("llmDBenchmarkRef")) if data.get("llmDBenchmarkRef") else None,
            llm_d_repo_path=str(data.get("llmDRepoPath")) if data.get("llmDRepoPath") else None,
            llm_d_benchmark_repo_path=(
                str(data.get("llmDBenchmarkRepoPath")) if data.get("llmDBenchmarkRepoPath") else None
            ),
            draft=bool(data.get("draft", False)),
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


def list_clusters(*, include_drafts: bool = False) -> list[Cluster]:
    _ensure_directories()
    clusters: list[Cluster] = []
    for path in cluster_settings.clusters_directory.glob("*.json"):
        try:
            data = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict) and data.get("id"):
            clusters.append(Cluster.from_dict(data))
    if not include_drafts:
        clusters = [cluster for cluster in clusters if not cluster.draft]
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


def _name_taken(name: str, *, exclude_id: str | None = None) -> bool:
    """Whether another *non-draft* cluster already uses ``name``.

    Drafts are excluded: they're invisible scratch state for an in-progress
    wizard (see create_cluster's ``draft`` flag) and, unlike finalized
    clusters, aren't reliably cleaned up (e.g. the wizard tab is closed
    before the draft-delete request lands). Counting them here would let a
    stale/abandoned draft permanently squat a name and block real recreation
    with a spurious "already exists" error.
    """
    clean = name.strip().lower()
    return any(
        cluster.id != exclude_id and cluster.name.strip().lower() == clean
        for cluster in list_clusters(include_drafts=False)
    )


def _require_unique_name(name: str, *, exclude_id: str | None = None) -> None:
    if _name_taken(name, exclude_id=exclude_id):
        raise ClusterOverviewError(
            f"A cluster named '{name.strip()}' already exists", status_code=409, code="cluster_name_conflict"
        )


def create_cluster(
    name: str,
    description: str,
    kubeconfig_text: str,
    *,
    proxy_mode: str = "auto",
    http_proxy: str | None = None,
    https_proxy: str | None = None,
    no_proxy: str | None = None,
    llm_d_ref: str | None = None,
    llm_d_benchmark_ref: str | None = None,
    draft: bool = False,
) -> Cluster:
    with _lock:
        _ensure_directories()
        _require_unique_name(name)
        cluster_id = _new_cluster_id()
        created_at = datetime.now(UTC).isoformat()
        metadata = {
            "id": cluster_id,
            "name": name,
            "description": description,
            "created_at": created_at,
            "proxy": {
                "mode": proxy_mode if proxy_mode in ("auto", "custom") else "auto",
                "httpProxy": http_proxy or None,
                "httpsProxy": https_proxy or None,
                "noProxy": no_proxy or None,
            },
            "llmDRef": llm_d_ref or None,
            "llmDBenchmarkRef": llm_d_benchmark_ref or None,
            "draft": draft,
        }
        metadata_path(cluster_id).write_text(json.dumps(metadata, indent=2) + "\n")
        config_path = kubeconfig_path(cluster_id)
        config_path.write_text(kubeconfig_text)
        os.chmod(config_path, 0o600)
        return Cluster.from_dict(metadata)


def update_cluster(cluster_id: str, **updates: Any) -> Cluster:
    """Patch a subset of a cluster's mutable settings (name/description/proxy/version
    refs) in place. Only keys present in ``updates`` are changed; anything else
    (created_at) is preserved from the existing record.
    """
    with _lock:
        path = metadata_path(cluster_id)
        try:
            data = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            raise ClusterOverviewError("Unknown cluster", status_code=404, code="cluster_not_found") from None
        if not isinstance(data, dict) or not data.get("id"):
            raise ClusterOverviewError("Unknown cluster", status_code=404, code="cluster_not_found")
        current = Cluster.from_dict(data)
        if "name" in updates and updates["name"] is not None:
            _require_unique_name(updates["name"], exclude_id=cluster_id)
        # Drafts are excluded from the create-time name check, so two
        # concurrent wizards could both draft the same name; re-check here
        # when a draft finalizes (draft True -> False) so the second one to
        # finish still gets a clear conflict instead of a silent duplicate.
        elif current.draft and updates.get("draft") is False:
            _require_unique_name(current.name, exclude_id=cluster_id)
        # A ref update without an accompanying repo-path update means the ref
        # changed independently of a completed download (e.g. the wizard's
        # Step 3 PATCH firing before the download finishes) -- the previously
        # recorded path, if any, refers to the *old* ref and must not be kept.
        llm_d_repo_path = updates.get("llm_d_repo_path", current.llm_d_repo_path)
        if "llm_d_ref" in updates and "llm_d_repo_path" not in updates and updates["llm_d_ref"] != current.llm_d_ref:
            llm_d_repo_path = None
        llm_d_benchmark_repo_path = updates.get("llm_d_benchmark_repo_path", current.llm_d_benchmark_repo_path)
        if (
            "llm_d_benchmark_ref" in updates
            and "llm_d_benchmark_repo_path" not in updates
            and updates["llm_d_benchmark_ref"] != current.llm_d_benchmark_ref
        ):
            llm_d_benchmark_repo_path = None
        merged = Cluster(
            id=current.id,
            name=updates.get("name", current.name),
            description=updates.get("description", current.description),
            created_at=current.created_at,
            proxy_mode=updates.get("proxy_mode", current.proxy_mode),
            http_proxy=updates.get("http_proxy", current.http_proxy),
            https_proxy=updates.get("https_proxy", current.https_proxy),
            no_proxy=updates.get("no_proxy", current.no_proxy),
            llm_d_ref=updates.get("llm_d_ref", current.llm_d_ref),
            llm_d_benchmark_ref=updates.get("llm_d_benchmark_ref", current.llm_d_benchmark_ref),
            llm_d_repo_path=llm_d_repo_path,
            llm_d_benchmark_repo_path=llm_d_benchmark_repo_path,
            draft=updates.get("draft", current.draft),
        )
        payload = merged.to_dict()
        # to_dict()'s key is "createdAt" (API-facing shape); the on-disk
        # metadata format historically uses the snake_case "created_at" key
        # (see the original create_cluster()/from_dict() pairing above), so
        # translate before writing to stay readable by from_dict().
        payload["created_at"] = payload.pop("createdAt")
        path.write_text(json.dumps(payload, indent=2) + "\n")
        return merged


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
