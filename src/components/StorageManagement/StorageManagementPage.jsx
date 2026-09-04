import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronLeft, ChevronRight, HardDrive, Plus, RefreshCw, Search, ServerCog } from 'lucide-react';
import { createStorageVolume, deleteStorageVolume, listStorageVolumes } from './storageManagementBackend';
import { EmptyState } from '../ui/EmptyState';
import { Button } from '../ui/Button';
import { Input, Select } from '../ui/FormControls';
import { SectionLabel } from '../ui/SectionLabel';
import { ModuleHeader } from '../ui/ModuleHeader';
import { ModulePage } from '../ui/ModulePage';
import { StorageVolumeTable } from './StorageVolumeTable';
import { CreateStorageVolumeModal } from './CreateStorageVolumeModal';
import { DeleteStorageVolumeModal } from './DeleteStorageVolumeModal';
import { STORAGE_KIND_OPTIONS, clusterOptions, errorMessage, kindLabel, summarizeStatuses } from './storagePresentation';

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

export function StorageManagementPage() {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState('');
    const [searchInput, setSearchInput] = useState('');
    const [query, setQuery] = useState('');
    const [kind, setKind] = useState('');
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
    // Cluster choices come from the unfiltered list so narrowing by cluster
    // never removes the option the user just picked.
    const [knownClusters, setKnownClusters] = useState([]);
    const [clusterNameById, setClusterNameById] = useState({});
    const [clusters, setClusters] = useState([]);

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
            const results = await listStorageVolumes({
                query,
                kind,
                clusterId,
                signal: controller.signal,
            });
            if (requestRef.current !== requestId) return;
            setItems(results);
            setError('');
            loadedOnceRef.current = true;
            if (!query && !kind && !clusterId) {
                setKnownClusters(clusterOptions(results));
            }
        } catch (failure) {
            if (failure?.name === 'AbortError' || requestRef.current !== requestId) return;
            setError(errorMessage(failure, 'Failed to load storage volumes'));
            setItems([]);
        } finally {
            if (requestRef.current === requestId) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [query, kind, clusterId]);

    useEffect(() => {
        load();
    }, [load]);

    useEffect(() => () => controllerRef.current?.abort(), []);

    // Only poll while a volume is still provisioning; otherwise there is
    // nothing that would change without a user action.
    const hasPending = items.some((item) => item.status === 'pending');
    useEffect(() => {
        if (!hasPending) return undefined;
        const timer = setInterval(load, POLL_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [hasPending, load]);

    useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    const summary = useMemo(() => summarizeStatuses(items), [items]);
    const mergedClusters = useMemo(() => {
        const merged = new Set([...knownClusters, ...clusterOptions(items)]);
        if (clusterId) merged.add(clusterId);
        return [...merged].sort();
    }, [knownClusters, items, clusterId]);

    const hasFilters = Boolean(query || kind || clusterId);

    useEffect(() => {
        setPage(0);
    }, [query, kind, clusterId, items.length]);

    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    const currentPage = Math.min(page, totalPages - 1);
    const pageStart = items.length === 0 ? 0 : currentPage * pageSize + 1;
    const pageEnd = Math.min(items.length, (currentPage + 1) * pageSize);
    const pagedItems = useMemo(
        () => items.slice(currentPage * pageSize, currentPage * pageSize + pageSize),
        [items, currentPage, pageSize]
    );

    const closeDialog = () => {
        setDialog(null);
        setSelected(null);
    };

    const openDelete = (item) => {
        setSelected(item);
        setDialog('delete');
    };

    const handleCreate = async (payload) => {
        const created = await createStorageVolume(payload);
        setItems((current) => [created, ...current]);
        setNotice('Storage volume creation started');
        closeDialog();
    };

    const handleDelete = async () => {
        const volumeId = selected.id;
        setMutatingId(volumeId);
        try {
            await deleteStorageVolume(volumeId);
            setItems((current) => current.filter((item) => item.id !== volumeId));
            setNotice('Storage volume deleted');
            closeDialog();
        } finally {
            setMutatingId(null);
        }
    };

    return (
        <ModulePage contentClassName="flex flex-col gap-4">
            <ModuleHeader
                icon={HardDrive}
                title="Storage"
                actions={(
                    <>
                        {notice && (
                            <span role="status" className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
                                <CheckCircle2 size={13} aria-hidden="true" />
                                {notice}
                            </span>
                        )}
                        <Button variant="secondary" size="icon" onClick={load} disabled={refreshing} title="Refresh" aria-label="Refresh storage volumes">
                            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
                        </Button>
                        <Button variant="sky" size="sm" onClick={() => setDialog('create')}>
                            <Plus size={14} aria-hidden="true" /> New storage volume
                        </Button>
                    </>
                )}
            />

            <section className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    <StatCard label="Total" value={summary.total} />
                    <StatCard label="Ready" value={summary.ready} tone="text-emerald-300" />
                    <StatCard label="Pending" value={summary.pending} tone="text-amber-300" />
                    <StatCard label="Failed" value={summary.failed} tone="text-rose-300" />
                </div>
            </section>

            <section
                aria-busy={loading || refreshing}
                className="relative rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl"
            >
              <div className="relative overflow-visible p-6">
                <SectionLabel>{`Storage volumes (${items.length})`}</SectionLabel>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_200px_200px]">
                    <div className="relative">
                        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" aria-hidden="true" />
                        <Input
                            type="search"
                            value={searchInput}
                            onChange={(event) => setSearchInput(event.target.value)}
                            placeholder="Search by name"
                            aria-label="Search storage volumes"
                            className="h-10 py-2 pl-9 text-xs"
                        />
                    </div>
                    <select
                        value={kind}
                        onChange={(event) => setKind(event.target.value)}
                        aria-label="Filter by type"
                        className="h-10 w-full rounded-xl border border-slate-800/40 bg-[#0b0f17] px-3 text-xs text-slate-300 outline-none transition focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/10"
                    >
                        <option value="">All types</option>
                        {STORAGE_KIND_OPTIONS.map((option) => (
                            <option key={option} value={option}>{kindLabel(option)}</option>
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
                    <p className="px-4 py-12 text-center text-xs text-slate-500">Loading storage volumes…</p>
                )}

                {!loading && error && (
                    <EmptyState
                        icon={<ServerCog size={28} />}
                        title="Could not load storage volumes"
                        message={error}
                        action={<Button variant="secondary" onClick={load}>Try again</Button>}
                    />
                )}

                {!loading && !error && items.length === 0 && (
                    <EmptyState
                        icon={<HardDrive size={28} />}
                        title={hasFilters ? 'No storage volumes match your filters' : 'No storage volumes yet'}
                        message={
                            hasFilters
                                ? 'Adjust the search text, type or cluster filter to widen the results.'
                                : 'Register a local disk, NFS share or dynamic PVC that Deployments can mount as a model cache.'
                        }
                        action={
                            hasFilters ? (
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        setSearchInput('');
                                        setKind('');
                                        setClusterId('');
                                    }}
                                >
                                    Clear filters
                                </Button>
                            ) : undefined
                        }
                    />
                )}

                {!loading && !error && items.length > 0 && (
                    <>
                    <StorageVolumeTable
                        items={pagedItems}
                        mutatingId={mutatingId}
                        clusterNameById={clusterNameById}
                        onDelete={openDelete}
                    />
                    <div className="mt-2 flex flex-col gap-3 border-t border-slate-800/60 px-1 pt-4 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between">
                        <span>
                            Showing {pageStart}–{pageEnd} of {items.length} storage volumes
                        </span>
                        <div className="flex items-center gap-2">
                            <label htmlFor="storage-page-size" className="text-slate-500">Rows per page</label>
                            <Select
                                id="storage-page-size"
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

            {dialog === 'create' && (
                <CreateStorageVolumeModal
                    clusters={clusters}
                    defaultClusterId={clusterId}
                    onCancel={closeDialog}
                    onCreate={handleCreate}
                />
            )}
            {dialog === 'delete' && <DeleteStorageVolumeModal volume={selected} onCancel={closeDialog} onDelete={handleDelete} />}
        </ModulePage>
    );
}

export default StorageManagementPage;
