"""Private cluster-session kubeconfig resolution for deployment workers."""

from __future__ import annotations

import re
import stat
import json
from dataclasses import dataclass
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

from llm_d_bench.cluster.settings import cluster_settings

_SESSION_ID = re.compile(r"^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$")
_SESSION_DIRECTORY = cluster_settings.session_directory
_SESSION_API_URL = cluster_settings.session_manager_url


@dataclass(frozen=True)
class ClusterSession:
    id: str
    server_id: str
    kubeconfig_path: Path
    created_at: str


def _session_value(session_id: object) -> str:
    session_value = str(session_id or "")
    if not _SESSION_ID.fullmatch(session_value):
        raise ValueError("cluster_session_id is invalid")
    return session_value


def require_active_session(session_id: object) -> ClusterSession:
    """Resolve a live BFF-managed tunnel session without exposing its kubeconfig."""
    session_value = _session_value(session_id)
    kubeconfig = (_SESSION_DIRECTORY / f"{session_value}.yaml").resolve()
    if kubeconfig.parent != _SESSION_DIRECTORY or not kubeconfig.is_file():
        raise ValueError("cluster session is no longer active")
    if stat.S_IMODE(kubeconfig.stat().st_mode) & 0o077:
        raise ValueError("cluster session kubeconfig has unsafe permissions")
    try:
        with urlopen(f"{_SESSION_API_URL}/{session_value}", timeout=3) as response:
            details = json.load(response)
    except HTTPError as error:
        if error.code == 404:
            raise ValueError("cluster session is no longer active") from error
        raise ValueError("cluster session validation failed") from error
    except (URLError, OSError, ValueError) as error:
        raise ValueError("cluster session manager is unavailable") from error
    if details.get("id") != session_value or details.get("status") != "connected":
        raise ValueError("cluster session is no longer active")
    return ClusterSession(session_value, str(details.get("serverId") or "unknown"), kubeconfig, str(details.get("createdAt") or ""))


def deployment_runtime_overrides(session_id: object) -> dict[str, str]:
    """Return the private kubeconfig environment for an active cluster session."""
    if not session_id:
        return {}
    return {"KUBECONFIG": str(require_active_session(session_id).kubeconfig_path)}