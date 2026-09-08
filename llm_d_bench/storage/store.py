"""Durable storage for Storage-owned volume records.

Mirrors ``llm_d_bench/deploy/run_store.py``'s JSON-file persistence pattern:
atomic writes guarded by an in-process lock, one file per record.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from uuid import uuid4

from llm_d_bench.storage.contracts import StorageVolume


class StorageVolumeStoreError(Exception):
    """Base error for the Storage volume store."""


class StorageVolumeStore:
    def __init__(self, base_dir: str | Path | None = None) -> None:
        self._base = Path(base_dir) if base_dir is not None else Path.home() / ".cache" / "llm-d-bench" / "storage"
        self._volumes_dir = self._base / "volumes"
        self._volumes_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def create(self, volume: StorageVolume) -> StorageVolume:
        with self._lock:
            path = self._volume_path(volume.id)
            if path.exists():
                raise StorageVolumeStoreError(f"storage volume already exists: {volume.id}")
            self._write(path, volume.model_dump(mode="json"))
            return volume

    def get(self, volume_id: str) -> StorageVolume | None:
        path = self._volume_path(volume_id)
        return self._load(path) if path.exists() else None

    def list(self) -> list[StorageVolume]:
        volumes = [
            volume
            for path in self._volumes_dir.glob("*.json")
            if (volume := self._load(path)) is not None
        ]
        return sorted(volumes, key=lambda volume: (volume.created_at, volume.id))

    def save(self, volume: StorageVolume) -> StorageVolume:
        with self._lock:
            path = self._volume_path(volume.id)
            if not path.exists():
                raise StorageVolumeStoreError(f"storage volume not found: {volume.id}")
            self._write(path, volume.model_dump(mode="json"))
            return volume

    def delete(self, volume_id: str) -> None:
        with self._lock:
            self._volume_path(volume_id).unlink(missing_ok=True)

    def _volume_path(self, volume_id: str) -> Path:
        return self._volumes_dir / f"{volume_id}.json"

    @staticmethod
    def _load(path: Path) -> StorageVolume | None:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        try:
            return StorageVolume.model_validate(payload)
        except ValueError:
            return None

    @staticmethod
    def _write(path: Path, payload: dict) -> None:
        """Write a record atomically so an interrupted write cannot truncate it."""
        temporary = path.with_suffix(f".{uuid4()}.tmp")
        try:
            temporary.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


_default_store: StorageVolumeStore | None = None


def default_store() -> StorageVolumeStore:
    global _default_store
    if _default_store is None:
        _default_store = StorageVolumeStore()
    return _default_store
