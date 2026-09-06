"""Durable storage for Model Cache entry records.

Mirrors ``llm_d_bench/storage/store.py``'s JSON-file persistence pattern:
atomic writes guarded by an in-process lock, one file per record.
"""

from __future__ import annotations

import json
import threading
from pathlib import Path
from uuid import uuid4

from llm_d_bench.model_cache.contracts import ModelCacheEntry


class ModelCacheStoreError(Exception):
    """Base error for the Model Cache entry store."""


class ModelCacheStore:
    def __init__(self, base_dir: str | Path | None = None) -> None:
        self._base = Path(base_dir) if base_dir is not None else Path.home() / ".llm-d-bench" / "model-cache"
        self._entries_dir = self._base / "entries"
        self._entries_dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()

    def create(self, entry: ModelCacheEntry) -> ModelCacheEntry:
        with self._lock:
            path = self._entry_path(entry.id)
            if path.exists():
                raise ModelCacheStoreError(f"model cache entry already exists: {entry.id}")
            self._write(path, entry.model_dump(mode="json"))
            return entry

    def get(self, entry_id: str) -> ModelCacheEntry | None:
        path = self._entry_path(entry_id)
        return self._load(path) if path.exists() else None

    def list(self) -> list[ModelCacheEntry]:
        entries = [
            entry
            for path in self._entries_dir.glob("*.json")
            if (entry := self._load(path)) is not None
        ]
        return sorted(entries, key=lambda entry: (entry.created_at, entry.id))

    def find_by_volume_and_source(self, storage_volume_id: str, source_display: str) -> ModelCacheEntry | None:
        """Return an existing entry for the same (volume, source) pair, if any.

        Used to make download requests idempotent (see design doc section 11).
        """
        for entry in self.list():
            if entry.storage_volume_id == storage_volume_id and entry.source.display_name() == source_display:
                return entry
        return None

    def list_for_volume(self, storage_volume_id: str) -> list[ModelCacheEntry]:
        return [entry for entry in self.list() if entry.storage_volume_id == storage_volume_id]

    def save(self, entry: ModelCacheEntry) -> ModelCacheEntry:
        with self._lock:
            path = self._entry_path(entry.id)
            if not path.exists():
                raise ModelCacheStoreError(f"model cache entry not found: {entry.id}")
            self._write(path, entry.model_dump(mode="json"))
            return entry

    def delete(self, entry_id: str) -> None:
        with self._lock:
            self._entry_path(entry_id).unlink(missing_ok=True)

    def _entry_path(self, entry_id: str) -> Path:
        return self._entries_dir / f"{entry_id}.json"

    @staticmethod
    def _load(path: Path) -> ModelCacheEntry | None:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        try:
            return ModelCacheEntry.model_validate(payload)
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


_default_store: ModelCacheStore | None = None


def default_store() -> ModelCacheStore:
    global _default_store
    if _default_store is None:
        _default_store = ModelCacheStore()
    return _default_store
