import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronLeft, ChevronRight, Download, Plus, RefreshCw, Search, ServerCog } from 'lucide-react';
import { createModelCacheEntry, deleteModelCacheEntry, listModelCacheEntries, retryModelCacheEntry } from './modelCacheBackend';
import { listStorageVolumes } from '../StorageManagement/storageManagementBackend';
import { EmptyState } from '../ui/EmptyState';
import { Button } from '../ui/Button';
import { Input, Select } from '../ui/FormControls';
import { SectionLabel } from '../ui/SectionLabel';
import { ModuleHeader } from '../ui/ModuleHeader';
import { ModulePage } from '../ui/ModulePage';
import { ModelCacheTable } from './ModelCacheTable';
import { DownloadModelModal } from './DownloadModelModal';
import { DeleteModelCacheModal } from './DeleteModelCacheModal';
import { ModelCacheLogsModal } from './ModelCacheLogsModal';
import { MODEL_CACHE_STATUS_OPTIONS, clusterOptions, errorMessage, sourceDisplayName, statusLabel, summarizeStatuses } from './modelCachePresentation';

const SEARCH_DEBOUNCE_MS = 300;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const DEFAULT_PAGE_SIZE = 20;
const POLL_INTERVAL_MS = 10000;

function StatCard({ label, value, tone = 'text-white' }) {
    return (
        <div className="flex h-full flex-col gap-2 rounded-xl border border-slate-700/60 bg-slate-800/60 p-4 text-left shadow-lg backdrop-blur-xl">
            <div className="truncate text-xs font-medium text-slate-400">{label}</div>
            <div className={`truncate text-3xl font-bold leading-none ${tone}`}>{value}</div>
        </div>
    );
}

export function ModelCachePage() {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState('');
    const [searchInput, setSearchInput] = useState('');
    const [query, setQuery] = useState('');
    const [status, setStatus] = useState('');
    const [clusterId, setClusterId] = useState('');
    const [dialog, setDialog] = useState(null);
    const [selected, setSelected] = useState(null);
    const [mutatingId, setMutatingId] = useState(null);
    const [notice, setNotice] = useState('');
    const [page, setPage] = useState(0);
    const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);

    const requestRef = useRef(0);
    const controllerRef = useRef(null);
    const loadedOnceRef = useRef(false);
    const [knownClusters, setKnownClusters] = useState([]);
    const [clusterNameById, setClusterNameById] = useState({});
    const [clusters, setClusters] = useState([]);
    const [volumeNameById, setVolumeNameById] = useState({});

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const response = await fetch('/api/cluster/clusters');
                const payload = await response.json().catch(() => ({}));
                if (cancelled || !response.ok || !Array.isArray(payload.items)) return;
                const names = {};
                for (const cluster of payload.items) {
                    if (cluster?.id) names[cluster.id] = cluster.name || cluster.id;
                }
                setClusterNameById(names);
                setClusters(payload.items);
            } catch {
                // Non-fatal: the table falls back to showing the raw cluster id.
            }
        })();
        return () => { cancelled = true; };
    }, []);

    // Storage volume names are looked up once so the table can show a
    // friendly name instead of a raw id; harmless if a volume is later
    // deleted (the id itself is still shown as a fallback).
    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const volumes = await listStorageVolumes({});
                if (cancelled) return;
                const names = {};
                for (const volume of volumes) names[volume.id] = volume.name || volume.id;
                setVolumeNameById(names);
            } catch {
                // Non-fatal: the table falls back to showing the raw volume id.
            }
        })();
        return () => { cancelled = true; };
    }, []);

    useEffect(() => {
        const timer = setTimeout(() => setQuery(searchInput.trim()), SEARCH_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [searchInput]);

    const load = useCallback(async () => {
        const requestId = requestRef.current + 1;
        requestRef.current = requestId;
        controllerRef.current?.abort();
        const controller = new AbortController();
        controllerRef.current = controller;

        if (loadedOnceRef.current) setRefreshing(true);
        try {
            const results = await listModelCacheEntries({ clusterId, signal: controller.signal });
            if (requestRef.current !== requestId) return;
            setItems(results);
            setError('');
            loadedOnceRef.current = true;
            if (!clusterId) setKnownClusters(clusterOptions(results));
        } catch (failure) {
            if (failure?.name === 'AbortError' || requestRef.current !== requestId) return;
            setError(errorMessage(failure, 'Failed to load model cache entries'));
            setItems([]);
        } finally {
            if (requestRef.current === requestId) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [clusterId]);

    useEffect(() => {
        load();
    }, [load]);

    useEffect(() => () => controllerRef.current?.abort(), []);

    // Only poll while an entry is still downloading/deleting; otherwise
    // nothing would change without a user action.
    const hasInFlight = items.some((item) => item.status === 'pending' || item.status === 'downloading' || item.status === 'deleting');
    useEffect(() => {
        if (!hasInFlight) return undefined;
        const timer = setInterval(load, POLL_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [hasInFlight, load]);

    useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    const filteredItems = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return items.filter((item) => {
            if (status && item.status !== status) return false;
            if (needle && !sourceDisplayName(item).toLowerCase().includes(needle)) return false;
            return true;
        });
    }, [items, query, status]);

    const summary = useMemo(() => summarizeStatuses(items), [items]);
    const mergedClusters = useMemo(() => {
        const merged = new Set([...knownClusters, ...clusterOptions(items)]);
        if (clusterId) merged.add(clusterId);
        return [...merged].sort();
    }, [knownClusters, items, clusterId]);

    const hasFilters = Boolean(query || status || clusterId);

    useEffect(() => {
        setPage(0);
    }, [query, status, clusterId, items.length]);

    const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
    const currentPage = Math.min(page, totalPages - 1);
    const pageStart = filteredItems.length === 0 ? 0 : currentPage * pageSize + 1;
    const pageEnd = Math.min(filteredItems.length, (currentPage + 1) * pageSize);
    const pagedItems = useMemo(
        () => filteredItems.slice(currentPage * pageSize, currentPage * pageSize + pageSize),
        [filteredItems, currentPage, pageSize]
    );

    const closeDialog = () => {
        setDialog(null);
        setSelected(null);
    };

    const openDelete = (item) => {
        setSelected(item);
        setDialog('delete');
    };

    const openLogs = (item) => {
        setSelected(item);
        setDialog('logs');
    };

    const handleCreate = async (payload) => {
        const created = await createModelCacheEntry(payload);
        setItems((current) => {
            const withoutDuplicate = current.filter((item) => item.id !== created.id);
            return [created, ...withoutDuplicate];
        });
        setNotice('Model download started');
        closeDialog();
    };

    const handleRetry = async (item) => {
        setMutatingId(item.id);
        try {
            const updated = await retryModelCacheEntry(item.id);
            setItems((current) => current.map((existing) => (existing.id === updated.id ? updated : existing)));
            setNotice('Retry started');
        } catch (failure) {
            setError(errorMessage(failure, 'Failed to retry download'));
        } finally {
            setMutatingId(null);
        }
    };

    const handleDelete = async () => {
        const entryId = selected.id;
        setMutatingId(entryId);
        try {
            const updated = await deleteModelCacheEntry(entryId);
            if (updated.status === 'deleted') {
                // Removed synchronously on the backend (it never reached
                // "ready", so there was nothing on the shared volume that
                // needed a mount-dependent cleanup Job) -- drop it from the
                // list immediately instead of merging in the minimal payload.
                setItems((current) => current.filter((item) => item.id !== entryId));
                setNotice('Deleted');
            } else {
                setItems((current) => current.map((item) => (item.id === updated.id ? updated : item)));
                setNotice('Deletion started');
            }
            closeDialog();
        } finally {
            setMutatingId(null);
        }
    };

    return (
        <ModulePage contentClassName="flex flex-col gap-4">
            <ModuleHeader
                icon={Download}
                title="Model cache"
                actions={(
                    <>
                        {notice && (
                            <span role="status" className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
                                <CheckCircle2 size={13} aria-hidden="true" />
                                {notice}
                            </span>
                        )}
                        <Button variant="secondary" size="icon" onClick={load} disabled={refreshing} title="Refresh" aria-label="Refresh model cache entries">
                            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
                        </Button>
                        <Button variant="sky" size="sm" onClick={() => setDialog('download')}>
                            <Plus size={14} aria-hidden="true" /> Download model
                        </Button>
                    </>
                )}
            />

            <section className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                    <StatCard label="Total" value={summary.total} />
                    <StatCard label="Ready" value={summary.ready} tone="text-emerald-300" />
                    <StatCard label="Downloading" value={summary.pending + summary.downloading} tone="text-cyan-300" />
                    <StatCard label="Failed" value={summary.failed} tone="text-rose-300" />
                    <StatCard label="Deleting" value={summary.deleting} tone="text-slate-300" />
                </div>
            </section>

            <section
                aria-busy={loading || refreshing}
                className="relative rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl"
            >
              <div className="relative overflow-visible p-6">
                <SectionLabel>{`Cached models (${filteredItems.length})`}</SectionLabel>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_200px_200px]">
                    <div className="relative">
                        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" aria-hidden="true" />
                        <Input
                            type="search"
                            value={searchInput}
                            onChange={(event) => setSearchInput(event.target.value)}
                            placeholder="Search by model"
                            aria-label="Search cached models"
                            className="h-10 py-2 pl-9 text-xs"
                        />
                    </div>
                    <select
                        value={status}
                        onChange={(event) => setStatus(event.target.value)}
                        aria-label="Filter by status"
                        className="h-10 w-full rounded-xl border border-slate-800/40 bg-[#0b0f17] px-3 text-xs text-slate-300 outline-none transition focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/10"
                    >
                        <option value="">All statuses</option>
                        {MODEL_CACHE_STATUS_OPTIONS.map((option) => (
                            <option key={option} value={option}>{statusLabel(option)}</option>
                        ))}
                    </select>
                    <select
                        value={clusterId}
                        onChange={(event) => setClusterId(event.target.value)}
                        aria-label="Filter by cluster"
                        className="h-10 w-full rounded-xl border border-slate-800/40 bg-[#0b0f17] px-3 text-xs text-slate-300 outline-none transition focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/10"
                    >
                        <option value="">All clusters</option>
                        {mergedClusters.map((cluster) => (
                            <option key={cluster} value={cluster}>{clusterNameById[cluster] || cluster}</option>
                        ))}
                    </select>
                </div>
                <div className="mt-3">
                {loading && (
                    <p className="px-4 py-12 text-center text-xs text-slate-500">Loading model cache entries…</p>
                )}

                {!loading && error && (
                    <EmptyState
                        icon={<ServerCog size={28} />}
                        title="Could not load model cache entries"
                        message={error}
                        action={<Button variant="secondary" onClick={load}>Try again</Button>}
                    />
                )}

                {!loading && !error && filteredItems.length === 0 && (
                    <EmptyState
                        icon={<Download size={28} />}
                        title={hasFilters ? 'No cached models match your filters' : 'No cached models yet'}
                        message={
                            hasFilters
                                ? 'Adjust the search text, status or cluster filter to widen the results.'
                                : 'Download a model from HuggingFace into one of your storage volumes so Deployments can use it as a model cache.'
                        }
                        action={
                            hasFilters ? (
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        setSearchInput('');
                                        setStatus('');
                                        setClusterId('');
                                    }}
                                >
                                    Clear filters
                                </Button>
                            ) : undefined
                        }
                    />
                )}

                {!loading && !error && filteredItems.length > 0 && (
                    <>
                    <ModelCacheTable
                        items={pagedItems}
                        mutatingId={mutatingId}
                        clusterNameById={clusterNameById}
                        volumeNameById={volumeNameById}
                        onRetry={handleRetry}
                        onViewLogs={openLogs}
                        onDelete={openDelete}
                    />
                    <div className="mt-2 flex flex-col gap-3 border-t border-slate-800/60 px-1 pt-4 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between">
                        <span>
                            Showing {pageStart}–{pageEnd} of {filteredItems.length} cached models
                        </span>
                        <div className="flex items-center gap-2">
                            <label htmlFor="model-cache-page-size" className="text-slate-500">Rows per page</label>
                            <Select
                                id="model-cache-page-size"
                                className="h-8 w-20 text-xs"
                                value={String(pageSize)}
                                onChange={(event) => {
                                    setPageSize(Number(event.target.value));
                                    setPage(0);
                                }}
                            >
                                {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size} className="text-xs">{size}</option>)}
                            </Select>
                            <Button
                                variant="secondary"
                                size="sm"
                                disabled={currentPage === 0}
                                onClick={() => setPage((current) => Math.max(0, current - 1))}
                                aria-label="Previous page"
                            >
                                <ChevronLeft size={14} />
                            </Button>
                            <span className="min-w-20 text-center text-slate-300">Page {currentPage + 1} of {totalPages}</span>
                            <Button
                                variant="secondary"
                                size="sm"
                                disabled={currentPage + 1 >= totalPages}
                                onClick={() => setPage((current) => Math.min(totalPages - 1, current + 1))}
                                aria-label="Next page"
                            >
                                <ChevronRight size={14} />
                            </Button>
                        </div>
                    </div>
                    </>
                )}
                </div>
              </div>
            </section>

            {dialog === 'download' && (
                <DownloadModelModal
                    clusters={clusters}
                    defaultClusterId={clusterId}
                    onCancel={closeDialog}
                    onCreate={handleCreate}
                />
            )}
            {dialog === 'delete' && <DeleteModelCacheModal entry={selected} onCancel={closeDialog} onDelete={handleDelete} />}
            {dialog === 'logs' && <ModelCacheLogsModal entry={selected} onClose={closeDialog} />}
        </ModulePage>
    );
}

export default ModelCachePage;
