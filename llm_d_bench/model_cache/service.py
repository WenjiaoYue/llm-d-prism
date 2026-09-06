"""Service layer wiring Model Cache requests to the store, storage volumes, and Jobs.

See ``specs/changes/model-cache-design.md`` section 8 for the full request
flow and section 11 for the Storage-module delete guard this module exposes
(``list_entries_for_volume``).
"""

from __future__ import annotations

from llm_d_bench.model_cache import jobs
from llm_d_bench.model_cache.contracts import (
    ModelCacheCreateRequest,
    ModelCacheEntry,
    ModelCacheEntryStatus,
    ModelSourceKind,
    hf_cache_path,
)
from llm_d_bench.model_cache.jobs import ModelCacheJobError
from llm_d_bench.model_cache.store import ModelCacheStore, default_store
from llm_d_bench.storage.contracts import StorageVolume, StorageVolumeKind
from llm_d_bench.storage.service import get_ready_volume

_FAILURE_STATUSES = frozenset({"failed"})
_IN_PROGRESS_STATUSES = frozenset({"pending", "downloading"})
# Entries in these lifecycle states already have a Job actively mutating
# node_progress; a node-drift check/fix would race with it, so they're
# skipped by both the read-time drift check and the sync actions below.
_BUSY_STATUSES = frozenset({
    ModelCacheEntryStatus.PENDING,
    ModelCacheEntryStatus.DOWNLOADING,
    ModelCacheEntryStatus.DELETING,
})


class ModelCacheNotFoundError(Exception):
    """Raised when a model cache entry does not exist."""


class ModelCatalogNotSupportedError(Exception):
    """Raised when a request names the not-yet-implemented Model Catalog source."""


class ModelCacheInvalidStateError(Exception):
    """Raised when an operation is attempted against an entry in the wrong status."""


def _overall_status(entry: ModelCacheEntry) -> ModelCacheEntryStatus:
    statuses = {progress.status for progress in entry.node_progress}
    if not statuses:
        return entry.status
    if statuses <= {"ready"}:
        return ModelCacheEntryStatus.READY
    if statuses & _FAILURE_STATUSES and not (statuses & _IN_PROGRESS_STATUSES):
        return ModelCacheEntryStatus.FAILED
    return entry.status


async def _refresh(entry: ModelCacheEntry, *, store: ModelCacheStore) -> ModelCacheEntry | None:
    """Refresh an in-progress entry from its live Job(s); called lazily on read.

    Returns ``None`` if a delete Job finished successfully, in which case the
    entry record has already been removed from the store. Also self-heals a
    ``deleting`` entry whose delete Job was never actually created (see
    ``jobs.ensure_delete_started``), which would otherwise be stuck forever
    since the frontend disables its own Delete button once an entry is
    already ``deleting``.
    """
    if entry.status not in (ModelCacheEntryStatus.DOWNLOADING, ModelCacheEntryStatus.DELETING):
        return entry
    volume = get_or_none_volume(entry.storage_volume_id)
    if volume is None:
        return entry
    action = "delete" if entry.status == ModelCacheEntryStatus.DELETING else "download"
    if entry.status == ModelCacheEntryStatus.DELETING:
        try:
            entry = await jobs.ensure_delete_started(entry, volume=volume)
        except ModelCacheJobError as error:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = f"delete failed: {str(error)[:480]}"
            store.save(entry)
            return entry
    entry = await jobs.poll_progress(entry, volume=volume, action=action)
    status = _overall_status(entry)
    if status == ModelCacheEntryStatus.READY and entry.status == ModelCacheEntryStatus.DELETING:
        store.delete(entry.id)
        return None
    if status != entry.status:
        entry.status = status
        if status == ModelCacheEntryStatus.FAILED:
            failed_nodes = [progress.node for progress in entry.node_progress if progress.status == "failed"]
            entry.failure_detail = f"failed on node(s): {', '.join(sorted(failed_nodes))}"
    store.save(entry)
    return entry


def get_or_none_volume(volume_id: str) -> StorageVolume | None:
    from llm_d_bench.storage.service import default_service

    return default_service().get(volume_id)


class ModelCacheService:
    """Facade combining the store, storage-volume lookups, and Job orchestration."""

    def __init__(self, store: ModelCacheStore | None = None) -> None:
        self._store = store or default_store()

    async def list(self, *, cluster_id: str | None = None, storage_volume_id: str | None = None) -> list[ModelCacheEntry]:
        entries = []
        for entry in self._store.list():
            refreshed = await _refresh(entry, store=self._store)
            if refreshed is None:
                continue
            entries.append(refreshed)
        if cluster_id:
            entries = [entry for entry in entries if entry.cluster_id == cluster_id]
        if storage_volume_id:
            entries = [entry for entry in entries if entry.storage_volume_id == storage_volume_id]
        return entries

    async def get(self, entry_id: str) -> ModelCacheEntry:
        entry = self._store.get(entry_id)
        if entry is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        refreshed = await _refresh(entry, store=self._store)
        if refreshed is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        return refreshed

    async def request_download(self, request: ModelCacheCreateRequest) -> ModelCacheEntry:
        """Validate the request and register a pending entry (Jobs start async, see ``provision``)."""
        if request.source.kind == ModelSourceKind.MODEL_CATALOG:
            raise ModelCatalogNotSupportedError("model-catalog sources are not implemented yet")
        volume = await get_ready_volume(request.storage_volume_id, cluster_id=request.cluster_id)
        source_display = request.source.display_name()
        existing = self._store.find_by_volume_and_source(volume.id, source_display)
        if existing and existing.status in (ModelCacheEntryStatus.PENDING, ModelCacheEntryStatus.DOWNLOADING):
            return existing
        assert request.source.huggingface is not None  # enforced by ModelSourceKind check above
        cache_path = hf_cache_path(request.source.huggingface.repo_id)
        if existing:
            existing.source = request.source
            existing.token_source = request.token_source
            existing.cache_path = cache_path
            existing.status = ModelCacheEntryStatus.PENDING
            existing.failure_detail = None
            existing.node_progress = []
            return self._store.save(existing)
        entry = ModelCacheEntry(
            clusterId=request.cluster_id,
            storageVolumeId=volume.id,
            source=request.source,
            tokenSource=request.token_source,
            cachePath=cache_path,
        )
        return self._store.create(entry)

    async def provision(self, entry_id: str) -> None:
        """Kick off the download Job(s) for a pending entry (fire-and-forget background task)."""
        entry = self._store.get(entry_id)
        if entry is None or entry.status != ModelCacheEntryStatus.PENDING:
            return
        volume = get_or_none_volume(entry.storage_volume_id)
        if volume is None:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = "storage volume no longer exists"
            self._store.save(entry)
            return
        entry.status = ModelCacheEntryStatus.DOWNLOADING
        self._store.save(entry)
        # ``retry()`` trims node_progress down to only the previously-failed
        # nodes before flipping the entry back to PENDING; forward that
        # restriction here so a retry only re-downloads on those nodes
        # instead of re-targeting every ready node from scratch.
        retry_nodes = [progress.node for progress in entry.node_progress] or None
        try:
            entry = await jobs.start_download(entry, volume=volume, nodes=retry_nodes)
        except ModelCacheJobError as error:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = str(error)[:500]
        self._store.save(entry)

    def retry(self, entry_id: str) -> ModelCacheEntry:
        entry = self._store.get(entry_id)
        if entry is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        if entry.status != ModelCacheEntryStatus.FAILED:
            raise ModelCacheInvalidStateError("only failed entries can be retried")
        failed_nodes = [progress.node for progress in entry.node_progress if progress.status == "failed"]
        entry.node_progress = [progress for progress in entry.node_progress if progress.node in failed_nodes]
        entry.status = ModelCacheEntryStatus.PENDING
        entry.failure_detail = None
        return self._store.save(entry)

    async def request_delete(self, entry_id: str) -> ModelCacheEntry | None:
        """Delete an entry, skipping the mount-dependent cleanup Job when safe.

        An entry that never reached ``ready`` on any node has no confirmed
        data written to the shared cache path (it's still ``pending``,
        mid-``downloading``, or ``failed`` before ever completing), so there
        is nothing on the volume that requires mounting it to clean up.
        Removing it immediately (after best-effort deleting any of its
        download Jobs, which is a plain Kubernetes-API object delete and
        never itself requires the volume to mount) avoids forcing the user
        to wait on a delete Job that would mount the same volume a failed
        download Job already couldn't -- e.g. an NFS server rejecting the
        node. Only an entry that has actually written data (``ready`` on at
        least one node) goes through the ``deleting`` + ``provision_delete``
        Job flow, since that's the only case where real cleanup is needed.
        Returns ``None`` when the entry was removed synchronously here.
        """
        entry = self._store.get(entry_id)
        if entry is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        ever_ready = entry.status == ModelCacheEntryStatus.READY or any(
            progress.status == "ready" for progress in entry.node_progress
        )
        if not ever_ready:
            # Applies even if a previous request already flipped this entry to
            # ``deleting`` (e.g. before this self-heal existed, or a prior
            # attempt got stuck the same way) -- there's still nothing ``ready``
            # recorded, so it's still safe to remove immediately.
            volume = get_or_none_volume(entry.storage_volume_id)
            if volume is not None:
                await jobs.delete_jobs_for_entry(entry, volume=volume)
            self._store.delete(entry.id)
            return None
        if entry.status == ModelCacheEntryStatus.DELETING:
            return entry
        entry.status = ModelCacheEntryStatus.DELETING
        entry.failure_detail = None
        return self._store.save(entry)

    async def provision_delete(self, entry_id: str) -> None:
        entry = self._store.get(entry_id)
        if entry is None or entry.status != ModelCacheEntryStatus.DELETING:
            return
        volume = get_or_none_volume(entry.storage_volume_id)
        if volume is None:
            # Storage volume is already gone; nothing left to clean up on disk.
            self._store.delete(entry.id)
            return
        try:
            entry = await jobs.start_delete(entry, volume=volume)
            self._store.save(entry)
        except ModelCacheJobError as error:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = f"delete failed: {str(error)[:480]}"
            self._store.save(entry)

    async def compute_pending_sync(self, entries: list[ModelCacheEntry]) -> dict[str, list[str]]:
        """Return, per entry, cluster nodes never targeted by its downloads.

        Skips entries that already have a Job in flight (``_BUSY_STATUSES``)
        and volumes that are not ``local-disk`` (no per-node concept there).
        Node listings are cached per cluster id within this call so a batch
        of entries on the same cluster only pays for one ``kubectl get
        nodes`` regardless of how many entries/volumes it covers.
        """
        pending: dict[str, list[str]] = {}
        volume_cache: dict[str, StorageVolume | None] = {}
        for entry in entries:
            if entry.status in _BUSY_STATUSES:
                continue
            if entry.storage_volume_id not in volume_cache:
                volume_cache[entry.storage_volume_id] = get_or_none_volume(entry.storage_volume_id)
            volume = volume_cache[entry.storage_volume_id]
            if volume is None or volume.kind != StorageVolumeKind.LOCAL_DISK:
                continue
            missing = await jobs.missing_nodes(entry, volume)
            if missing:
                pending[entry.id] = missing
        return pending

    async def sync_nodes(self, entry_id: str) -> ModelCacheEntry:
        """Flip an entry back to DOWNLOADING if it has unsynced cluster nodes.

        The actual Job creation happens in ``provision_new_nodes`` (fired as
        a background task by the router, mirroring ``request_download``),
        so this only needs to do the synchronous state transition.
        """
        entry = self._store.get(entry_id)
        if entry is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        if entry.status in _BUSY_STATUSES:
            return entry
        volume = get_or_none_volume(entry.storage_volume_id)
        if volume is None or volume.kind != StorageVolumeKind.LOCAL_DISK:
            return entry
        missing = await jobs.missing_nodes(entry, volume)
        if not missing:
            return entry
        entry.status = ModelCacheEntryStatus.DOWNLOADING
        return self._store.save(entry)

    async def provision_new_nodes(self, entry_id: str) -> None:
        entry = self._store.get(entry_id)
        if entry is None or entry.status != ModelCacheEntryStatus.DOWNLOADING:
            return
        volume = get_or_none_volume(entry.storage_volume_id)
        if volume is None:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = "storage volume no longer exists"
            self._store.save(entry)
            return
        try:
            updated = await jobs.start_download_for_new_nodes(entry, volume=volume)
        except ModelCacheJobError as error:
            entry.status = ModelCacheEntryStatus.FAILED
            entry.failure_detail = str(error)[:500]
            self._store.save(entry)
            return
        # ``updated`` is None if another reader already synced this entry's
        # nodes between ``sync_nodes`` and here (or it had nothing to sync
        # after all); restore it to whatever _refresh() would compute next
        # read rather than leaving it stuck at DOWNLOADING with no Jobs.
        if updated is None:
            entry.status = _overall_status(entry)
            self._store.save(entry)
            return
        self._store.save(updated)

    async def sync_all_nodes(self, *, cluster_id: str | None = None) -> list[ModelCacheEntry]:
        """One-click fix for every entry whose volume gained cluster nodes it
        was never synced to. Flips each affected entry to DOWNLOADING
        synchronously; callers are expected to fire ``provision_new_nodes``
        for each returned entry as a background task, exactly like a single
        ``sync_nodes`` call.
        """
        changed: list[ModelCacheEntry] = []
        for entry in self._store.list():
            if cluster_id and entry.cluster_id != cluster_id:
                continue
            synced = await self.sync_nodes(entry.id)
            if synced.status == ModelCacheEntryStatus.DOWNLOADING:
                changed.append(synced)
        return changed

    def list_entries_for_volume(self, storage_volume_id: str) -> list[ModelCacheEntry]:
        """Used by ``storage.service.delete`` to reject deleting a volume still in use."""
        return self._store.list_for_volume(storage_volume_id)

    async def get_logs(self, entry_id: str, *, node: str | None = None) -> str:
        """Return the tail of the most relevant Job's logs for an entry.

        Defaults to the first node's Job (or the shared ``*`` Job for
        nfs/dynamic-pvc volumes) when ``node`` is not given.
        """
        entry = self._store.get(entry_id)
        if entry is None:
            raise ModelCacheNotFoundError(f"model cache entry not found: {entry_id}")
        volume = get_or_none_volume(entry.storage_volume_id)
        if volume is None:
            raise ModelCacheNotFoundError(f"storage volume no longer exists: {entry.storage_volume_id}")
        target_node = node or (entry.node_progress[0].node if entry.node_progress else "*")
        action = "delete" if entry.status == ModelCacheEntryStatus.DELETING else "download"
        return await jobs.tail_logs(entry, volume=volume, node=target_node, action=action)


def default_service() -> ModelCacheService:
    return ModelCacheService(default_store())


def list_entries_for_volume(storage_volume_id: str) -> list[ModelCacheEntry]:
    """Module-level convenience wrapper so ``storage/service.py`` need not build a facade."""
    return default_service().list_entries_for_volume(storage_volume_id)
