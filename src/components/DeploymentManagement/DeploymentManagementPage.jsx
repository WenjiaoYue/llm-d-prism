import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronLeft, ChevronRight, RefreshCw, Rocket, Search, ServerCog } from 'lucide-react';
import {
    deleteDeploymentExecution,
    connectDeploymentExecution,
    listDeploymentExecutions,
    pendingDeploymentExecutions,
    searchLocalDeploymentRuns,
    updateDeploymentMetadata,
} from '../OptimizationWorkspace/remoteDeployBackend';
import { manageDeploymentMonitoring } from '../ClusterMonitoringStack/clusterMonitoringStackBackend';
import { MultiSelectDropdown } from '../common/MultiSelectDropdown';
import { EmptyState } from '../ui/EmptyState';
import { Button } from '../ui/Button';
import { Input, Select } from '../ui/FormControls';
import { SectionLabel } from '../ui/SectionLabel';
import { ModuleHeader } from '../ui/ModuleHeader';
import { ModulePage } from '../ui/ModulePage';
import { DeploymentTable } from './DeploymentTable';
import { DeploymentDetailsModal } from './DeploymentDetailsModal';
import { EditDeploymentModal } from './EditDeploymentModal';
import { DeleteDeploymentModal } from './DeleteDeploymentModal';
import { DeploymentPodsLogsModal } from './DeploymentPodsLogsModal';
import {
    STATUS_FILTER_OPTIONS,
    clusterOptions,
    errorMessage,
    statusLabel,
    summarizeStatuses,
} from './deploymentPresentation';

const SEARCH_DEBOUNCE_MS = 300;
const DEPLOYMENT_REFRESH_INTERVAL_MS = 5000;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const DEFAULT_PAGE_SIZE = 20;

function StatCard({ label, value, tone = 'text-white' }) {
    return (
        <div className="flex h-full flex-col gap-2 rounded-xl border border-slate-700/60 bg-slate-800/60 p-4 text-left shadow-lg backdrop-blur-xl">
            <div className="truncate text-xs font-medium text-slate-400">{label}</div>
            <div className={`truncate text-3xl font-bold leading-none ${tone}`}>{value}</div>
        </div>
    );
}

export function DeploymentManagementPage({ onNavigate } = {}) {
    const [items, setItems] = useState([]);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState('');
    const [searchInput, setSearchInput] = useState('');
    const [query, setQuery] = useState('');
    const [statuses, setStatuses] = useState(new Set());
    const [clusterId, setClusterId] = useState('');
    const [dialog, setDialog] = useState(null);
    const [selected, setSelected] = useState(null);
    const [mutatingId, setMutatingId] = useState(null);
    const [connectingEndpointId, setConnectingEndpointId] = useState('');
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
            const executions = await listDeploymentExecutions({
                query,
                statuses: [...statuses],
                clusterId,
                signal: controller.signal,
            });
            if (requestRef.current !== requestId) return;
            const runs = await searchLocalDeploymentRuns(query);
            if (requestRef.current !== requestId) return;
            const pending = pendingDeploymentExecutions(runs, new Set(executions.map((item) => item.execution_id)))
                .filter((item) => !clusterId || item.cluster_id === clusterId)
                .filter((item) => statuses.size === 0 || statuses.has(item.status));
            const results = [...pending, ...executions];
            setItems(results);
            setError('');
            loadedOnceRef.current = true;
            if (!query && statuses.size === 0 && !clusterId) {
                setKnownClusters(clusterOptions(results));
            }
        } catch (failure) {
            if (failure?.name === 'AbortError' || requestRef.current !== requestId) return;
            setError(errorMessage(failure, 'Failed to load deployments'));
            setItems([]);
        } finally {
            if (requestRef.current === requestId) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [query, statuses, clusterId]);

    useEffect(() => {
        load();
        const timer = setInterval(load, DEPLOYMENT_REFRESH_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [load]);

    useEffect(() => () => controllerRef.current?.abort(), []);

    useEffect(() => {
        if (!notice) return undefined;
        const timer = setTimeout(() => setNotice(''), 4000);
        return () => clearTimeout(timer);
    }, [notice]);

    const summary = useMemo(() => summarizeStatuses(items), [items]);
    const clusters = useMemo(() => {
        const merged = new Set([...knownClusters, ...clusterOptions(items)]);
        if (clusterId) merged.add(clusterId);
        return [...merged].sort();
    }, [knownClusters, items, clusterId]);

    const hasFilters = Boolean(query || statuses.size || clusterId);

    useEffect(() => {
        setPage(0);
    }, [query, statuses, clusterId, items.length]);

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

    const openDialog = (kind) => (item) => {
        setSelected(item);
        setDialog(kind);
    };

    const handleSave = async ({ displayName, description }) => {
        if (selected.pending) return;
        const executionId = selected.execution_id;
        setMutatingId(executionId);
        try {
            const updated = await updateDeploymentMetadata(executionId, { displayName, description });
            setItems((current) => current.map((item) => (item.execution_id === executionId ? updated : item)));
            setNotice('Deployment updated');
            closeDialog();
        } finally {
            setMutatingId(null);
        }
    };

    const handleDelete = async ({ deleteNamespace = false } = {}) => {
        if (selected.pending) return;
        const executionId = selected.execution_id;
        setMutatingId(executionId);
        try {
            try {
                await manageDeploymentMonitoring(executionId, 'uninstall', { clusterId: selected.cluster_id });
            } catch (monitoringError) {
                // Monitoring may not be installed for this deployment; don't block deletion on it.
                console.warn('Failed to uninstall deployment monitoring before delete', monitoringError);
            }
            await deleteDeploymentExecution(executionId, { deleteNamespace });
            setItems((current) => current.filter((item) => item.execution_id !== executionId));
            setNotice('Deployment deleted');
            closeDialog();
        } finally {
            setMutatingId(null);
        }
    };

    const handleConnectLocalEndpoint = async (item) => {
        if (!item?.execution_id) return;
        setConnectingEndpointId(item.execution_id);
        setError('');
        try {
            const result = await connectDeploymentExecution(item.execution_id);
            const forwarded = result?.forwarded_endpoint || result?.endpoint || '';
            if (forwarded) {
                setItems((current) => current.map((deployment) => (
                    deployment.execution_id === item.execution_id
                        ? { ...deployment, forwarded_endpoint: forwarded }
                        : deployment
                )));
                setNotice('Local endpoint connected');
            }
        } catch (failure) {
            setError(errorMessage(failure, 'Unable to connect local endpoint'));
        } finally {
            setConnectingEndpointId('');
        }
    };

    const toggleStatus = (value) => {
        // MultiSelectDropdown emits '' for the "All" entry.
        if (!value) {
            setStatuses(new Set());
            return;
        }
        setStatuses((current) => {
            const next = new Set(current);
            if (next.has(value)) next.delete(value);
            else next.add(value);
            return next;
        });
    };

    return (
        <ModulePage contentClassName="flex flex-col gap-4">
            <ModuleHeader
                icon={Rocket}
                title="Deployments"
                description="Track active model serving deployments, inspect endpoints, and update or remove existing services."
                actions={(
                    <>
                        {notice && (
                            <span role="status" className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-2.5 py-1.5 text-[11px] text-emerald-200">
                                <CheckCircle2 size={13} aria-hidden="true" />
                                {notice}
                            </span>
                        )}
                        <Button variant="secondary" size="icon" onClick={load} disabled={refreshing} title="Refresh" aria-label="Refresh deployments">
                            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} aria-hidden="true" />
                        </Button>
                    </>
                )}
            />

            <section className="flex flex-col gap-3">
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                    <StatCard label="Total" value={summary.total} />
                    <StatCard label="Ready" value={summary.Ready} />
                    <StatCard label="In progress" value={summary['In progress']} />
                    <StatCard label="Failed" value={summary.Failed} tone={summary.Failed > 0 ? 'text-rose-500 font-extrabold' : 'text-white'} />
                    <StatCard label="Cleaned" value={summary.Cleaned} />
                </div>
            </section>

            <section
                aria-busy={loading || refreshing}
                className="relative rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl"
            >
              <div className="relative overflow-visible p-6">
                <SectionLabel>{`Deployments (${items.length})`}</SectionLabel>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-[1fr_220px_220px]">
                    <div className="relative">
                        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" aria-hidden="true" />
                        <Input
                            type="search"
                            value={searchInput}
                            onChange={(event) => setSearchInput(event.target.value)}
                            placeholder="Search by name, description, model, namespace, guide or ID"
                            aria-label="Search deployments"
                            className="h-10 py-2 pl-9 text-xs"
                        />
                    </div>
                    <MultiSelectDropdown
                        label="Status"
                        options={STATUS_FILTER_OPTIONS}
                        selected={statuses}
                        onChange={toggleStatus}
                        formatLabel={statusLabel}
                        className="h-10"
                    />
                    <select
                        value={clusterId}
                        onChange={(event) => setClusterId(event.target.value)}
                        aria-label="Filter by cluster"
                        className="h-10 w-full rounded-xl border border-slate-800/40 bg-[#0b0f17] px-3 text-xs text-slate-300 outline-none transition focus:border-cyan-400 focus:ring-2 focus:ring-cyan-500/10"
                    >
                        <option value="">All clusters</option>
                        {clusters.map((cluster) => (
                            <option key={cluster} value={cluster}>{clusterNameById[cluster] || cluster}</option>
                        ))}
                    </select>
                </div>
                <div className="mt-3">
                {loading && (
                    <p className="px-4 py-12 text-center text-xs text-slate-500">Loading deployments…</p>
                )}

                {!loading && error && (
                    <EmptyState
                        icon={<ServerCog size={28} />}
                        title="Could not load deployments"
                        message={error}
                        action={<Button variant="secondary" onClick={load}>Try again</Button>}
                    />
                )}

                {!loading && !error && items.length === 0 && (
                    <EmptyState
                        icon={<Rocket size={28} />}
                        title={hasFilters ? 'No deployments match your filters' : 'No deployments yet'}
                        message={
                            hasFilters
                                ? 'Adjust the search text, status or cluster filter to widen the results.'
                                : 'Deployments created from the Evaluation workspace will appear here.'
                        }
                        action={
                            hasFilters ? (
                                <Button
                                    variant="secondary"
                                    onClick={() => {
                                        setSearchInput('');
                                        setStatuses(new Set());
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
                    <DeploymentTable
                        items={pagedItems}
                        mutatingId={mutatingId}
                        connectingEndpointId={connectingEndpointId}
                        clusterNameById={clusterNameById}
                        onInspect={openDialog('details')}
                        onViewPodsLogs={openDialog('pods-logs')}
                        onEdit={openDialog('edit')}
                        onDelete={openDialog('delete')}
                        onNavigate={onNavigate}
                        onConnectLocalEndpoint={handleConnectLocalEndpoint}
                    />
                    <div className="mt-2 flex flex-col gap-3 border-t border-slate-800/60 px-1 pt-4 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between">
                        <span>
                            Showing {pageStart}–{pageEnd} of {items.length} deployments
                        </span>
                        <div className="flex items-center gap-2">
                            <label htmlFor="deployments-page-size" className="text-slate-500">Rows per page</label>
                            <Select
                                id="deployments-page-size"
                                className="h-8 w-20 text-xs"
                                value={String(pageSize)}
                                onChange={(event) => {
                                    setPageSize(Number(event.target.value));
                                    setPage(0);
                                }}
                            >
                                {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size}>{size}</option>)}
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

            {dialog === 'details' && <DeploymentDetailsModal deployment={selected} clusterNameById={clusterNameById} onClose={closeDialog} onViewPodsLogs={openDialog('pods-logs')} />}
            {dialog === 'edit' && <EditDeploymentModal deployment={selected} onCancel={closeDialog} onSave={handleSave} />}
            {dialog === 'delete' && <DeleteDeploymentModal deployment={selected} onCancel={closeDialog} onDelete={handleDelete} />}
            {dialog === 'pods-logs' && <DeploymentPodsLogsModal deployment={selected} onClose={closeDialog} />}
        </ModulePage>
    );
}

export default DeploymentManagementPage;
