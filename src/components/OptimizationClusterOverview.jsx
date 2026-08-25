import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle2, ChevronDown, Cpu, Gpu, MemoryStick, Plus, RefreshCw, Server, Trash2, Upload, Webcam } from 'lucide-react';
import { Badge, Button, EmptyState, Input, Label, Modal, SectionLabel, Select, StatCard, StatusChip, Textarea, WellLitHeader } from './ui';

async function request(path, options = {}) {
    const response = await fetch(path, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || payload.detail || `Request failed (${response.status})`);
    return payload;
}

function syncSession(payload) {
    if (payload?.sessionId && payload?.cluster?.id) {
        sessionStorage.setItem('prism_cluster_session_id', payload.sessionId);
        sessionStorage.setItem('prism_cluster_server_id', payload.cluster.id);
    } else {
        sessionStorage.removeItem('prism_cluster_session_id');
        sessionStorage.removeItem('prism_cluster_server_id');
    }
}

function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function formatBytes(bytes) {
    if (!bytes || Number.isNaN(Number(bytes))) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let value = Number(bytes);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value % 1 === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function formatCores(value) {
    if (value == null || Number.isNaN(Number(value))) return '0';
    const num = Number(value);
    return Number.isInteger(num) ? String(num) : String(Math.round(num * 100) / 100);
}

function statusTone(status) {
    if (status === 'ready') return 'success';
    if (status === 'progressing') return 'warning';
    if (status === 'failed') return 'danger';
    return 'neutral';
}

export default function OptimizationClusterOverview({ onNavigate, onNavigateBack, onToggleMobileNav }) {
    const [clusters, setClusters] = useState([]);
    const [selectedId, setSelectedId] = useState('');
    const [overview, setOverview] = useState(null);
    const [clustersLoading, setClustersLoading] = useState(true);
    const [error, setError] = useState('');
    const [showCreate, setShowCreate] = useState(false);
    const [creating, setCreating] = useState(false);
    const [createError, setCreateError] = useState('');
    const [form, setForm] = useState({ name: '', description: '', file: null });
    const [openActions, setOpenActions] = useState(null);
    const [clusterSearch, setClusterSearch] = useState('');
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState('');

    const loadClusters = async (preferredId) => {
        try {
            setClustersLoading(true);
            setError('');
            const payload = await request('/api/cluster/clusters');
            const items = payload.items || [];
            setClusters(items);
            const ready = items.filter((cluster) => cluster.ready);
            setSelectedId((current) => {
                if (current && ready.some((cluster) => cluster.id === current)) return current;
                if (preferredId && ready.some((cluster) => cluster.id === preferredId)) return preferredId;
                return ready[0]?.id || '';
            });
        } catch (nextError) {
            setClusters([]);
            setError(nextError.message);
        } finally {
            setClustersLoading(false);
        }
    };

    useEffect(() => {
        loadClusters();
    }, []);

    useEffect(() => {
        if (!selectedId) { setOverview(null); return undefined; }
        let cancelled = false;
        const poll = async () => {
            try {
                const payload = await request(`/api/cluster/overview?clusterId=${encodeURIComponent(selectedId)}`);
                if (!cancelled) { setOverview(payload); setError(''); }
            } catch (nextError) {
                if (!cancelled) setError(nextError.message);
            }
        };
        poll();
        const interval = window.setInterval(poll, 5000);
        return () => { cancelled = true; window.clearInterval(interval); };
    }, [selectedId]);

    useEffect(() => {
        if (!selectedId) { syncSession(null); return undefined; }
        let cancelled = false;
        (async () => {
            try {
                const payload = await request(`/api/cluster/session?clusterId=${encodeURIComponent(selectedId)}`);
                if (!cancelled) syncSession(payload);
            } catch {
                if (!cancelled) syncSession(null);
            }
        })();
        return () => { cancelled = true; };
    }, [selectedId]);

    const confirmDelete = (cluster) => {
        setDeleteTarget(cluster);
        setDeleteError('');
    };

    const submitDelete = async () => {
        if (!deleteTarget) return;
        setDeleting(true);
        setDeleteError('');
        try {
            await request(`/api/cluster/clusters/${encodeURIComponent(deleteTarget.id)}`, { method: 'DELETE' });
            setDeleteTarget(null);
            await loadClusters();
        } catch (nextError) {
            setDeleteError(nextError.message);
        } finally {
            setDeleting(false);
        }
    };

    const openCreate = () => {
        setForm({ name: '', description: '', file: null });
        setCreateError('');
        setShowCreate(true);
    };

    const submitCreate = async (event) => {
        event.preventDefault();
        if (!form.name.trim() || !form.file) return;
        setCreating(true);
        setCreateError('');
        try {
            const body = new FormData();
            body.append('name', form.name.trim());
            body.append('description', (form.description || '').trim());
            body.append('file', form.file);
            const response = await fetch('/api/cluster/clusters', { method: 'POST', body });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.error || payload.detail || `Request failed (${response.status})`);
            setShowCreate(false);
            await loadClusters(payload?.cluster?.id);
        } catch (nextError) {
            setCreateError(nextError.message);
        } finally {
            setCreating(false);
        }
    };

    const kubernetes = overview?.kubernetes || {};
    const components = kubernetes.components || {};
    const nodes = kubernetes.nodes || [];
    const namespaces = kubernetes.namespaces || [];
    const hardware = kubernetes.hardware || {};
    const nodesReady = nodes.filter((node) => node.ready).length;
    const nodesTotal = nodes.length;
    const nodesTone = nodesTotal === 0 ? 'neutral' : nodesReady === nodesTotal ? 'success' : 'danger';
    const cpuTone = (hardware.cpuCores ?? 0) > 0 ? 'success' : 'danger';
    const memoryTone = (hardware.memoryBytes ?? 0) > 0 ? 'success' : 'danger';
    const gpuTone = (hardware.gpuCount ?? 0) > 0 ? 'success' : 'neutral';
    const pluginTone = statusTone(components.intelDevicePlugin?.status);
    const monitoringTone = statusTone(components.monitoring?.status);
    const readyClusters = clusters.filter((cluster) => cluster.ready);
    const selectedCluster = readyClusters.find((cluster) => cluster.id === selectedId) || overview?.cluster || null;
    const searchQuery = clusterSearch.trim().toLowerCase();
    const filteredClusters = searchQuery
        ? clusters.filter((cluster) => (cluster.name || '').toLowerCase().includes(searchQuery))
        : clusters;

    return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center pt-16 md:pl-24 w-full font-sans relative overflow-hidden bg-[radial-gradient(#334155_1.2px,transparent_1.2px)] bg-[size:24px_24px] bg-repeat">
            <div className="absolute top-0 -left-1/4 w-1/2 h-1/2 bg-cyan-600/20 rounded-full blur-3xl pointer-events-none animate-pulse" />
            <div className="absolute bottom-0 -right-1/4 w-1/2 h-1/2 bg-emerald-600/20 rounded-full blur-3xl pointer-events-none animate-pulse" style={{ animationDelay: '2s' }} />

            <WellLitHeader
                pageTitle="Cluster overview"
                badgeLabel="Optimization"
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                extraActions={
                    <Button variant="secondary" size="sm" onClick={() => loadClusters()} disabled={clustersLoading} title="Refresh cluster list">
                        <RefreshCw className={clustersLoading ? 'animate-spin' : ''} size={14} />
                        Refresh
                    </Button>
                }
            />

            <main className="w-full max-w-7xl px-6 py-8 flex flex-col space-y-6 z-10 relative">
                <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 p-6 shadow-2xl backdrop-blur-xl group transition-all duration-500 hover:border-cyan-500/30">
                    <div className="absolute -top-24 -right-24 w-64 h-64 bg-cyan-500/10 rounded-full blur-3xl group-hover:bg-cyan-500/20 transition-all duration-700 pointer-events-none" />
                    <div className="relative flex flex-col gap-6">
                        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-start">
                            <div className="min-w-0">
                                <SectionLabel>Overview</SectionLabel>
                                <div className="flex items-start gap-4">
                                    <div className="hidden sm:flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-cyan-500/20 bg-cyan-500/10 shadow-[0_0_24px_rgba(34,211,238,0.08)]">
                                        <Server className="h-6 w-6 text-cyan-300" />
                                    </div>
                                    <div>
                                        <h1 className="text-xl font-bold tracking-tight text-white">Cluster overview</h1>
                                        <p className="mt-1 text-sm text-slate-400">Manage clusters and their Kubernetes resources.</p>
                                    </div>
                                </div>
                            </div>
                            <div className="w-full sm:w-96 shrink-0 rounded-2xl border-2 border-dashed border-slate-800 bg-slate-950/40 p-5 transition-all hover:border-cyan-500/50">
                                <div className="flex items-center gap-2 text-cyan-400 font-semibold text-xs mb-3">
                                    <Upload size={16} />
                                    <span className="tracking-wide">Target cluster</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <Select
                                        id="overview-cluster"
                                        value={selectedId}
                                        onChange={(event) => setSelectedId(event.target.value)}
                                        disabled={!readyClusters.length}
                                        className="flex-1"
                                    >
                                        {!readyClusters.length && <option value="">No ready clusters</option>}
                                        {readyClusters.map((cluster) => (
                                            <option key={cluster.id} value={cluster.id}>{cluster.name || cluster.id}</option>
                                        ))}
                                    </Select>
                                    <Button
                                        variant="primary"
                                        size="md"
                                        className="shrink-0 bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white border-none shadow-md"
                                        disabled={!selectedId}
                                        onClick={() => onNavigate?.('optimization-deploy')}
                                    >
                                        Plan &amp; Deploy
                                    </Button>
                                </div>
                            </div>
                        </div>

                    </div>
                </section>

                {error && (
                    <div role="alert" className="rounded-2xl border border-red-500/30 bg-red-500/10 px-5 py-4 text-sm text-red-300 flex items-start gap-2">
                        <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                        <span>{error}</span>
                    </div>
                )}

                <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                    <div className="relative p-6">
                        <div className="flex items-center justify-between gap-4">
                            <SectionLabel>Clusters</SectionLabel>
                            <div className="flex flex-wrap items-center gap-2">
                                <Input
                                    value={clusterSearch}
                                    onChange={(event) => setClusterSearch(event.target.value)}
                                    placeholder="Search cluster name…"
                                    aria-label="Search clusters by name"
                                    className="w-44"
                                />
                                <Button size="sm" onClick={openCreate}><Plus size={14} />Create cluster</Button>
                            </div>
                        </div>
                        {!clusters.length && !clustersLoading ? (
                            <EmptyState
                                icon={<Server size={28} />}
                                title="No clusters yet"
                                message="Upload a kubeconfig to manage your first cluster."
                                action={<Button size="sm" onClick={openCreate}><Plus size={14} />Create cluster</Button>}
                            />
                        ) : !filteredClusters.length ? (
                            <p className="mt-4 rounded-xl border border-slate-800/60 bg-slate-950/40 px-5 py-6 text-center text-sm text-slate-500">
                                No clusters match “{clusterSearch.trim()}”.
                            </p>
                        ) : (
                            <div className="mt-2 overflow-x-auto rounded-xl border border-slate-800/60">
                                <table className="w-full min-w-[44rem] text-left text-sm">
                                    <thead className="bg-slate-950/60 text-slate-400">
                                        <tr>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Cluster</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Status</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Description</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Created</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider text-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-800/70">
                                        {filteredClusters.map((cluster) => (
                                            <tr key={cluster.id} className="transition-colors hover:bg-slate-800/40">
                                                <td className="px-5 py-3">
                                                    <span className="font-medium text-slate-200">{cluster.name}</span>
                                                    {cluster.id === selectedId && <span className="ml-2 text-[10px] font-bold uppercase tracking-wider text-cyan-400">Selected</span>}
                                                </td>
                                                <td className="px-5 py-3"><StatusChip status={cluster.ready ? 'ready' : 'failed'} label={cluster.ready ? 'Ready' : 'Not ready'} /></td>
                                                <td className="px-5 py-3 text-slate-400">{cluster.description || '—'}</td>
                                                <td className="px-5 py-3 text-xs text-slate-400">{formatDate(cluster.createdAt)}</td>
                                                <td className="px-5 py-3 text-right">
                                                    <button
                                                        type="button"
                                                        onClick={(event) => {
                                                            const rect = event.currentTarget.getBoundingClientRect();
                                                            setOpenActions((current) => (current?.id === cluster.id ? null : { id: cluster.id, top: rect.bottom, right: window.innerWidth - rect.right }));
                                                        }}
                                                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/70 bg-slate-900/40 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800/60 transition-colors"
                                                        aria-haspopup="menu"
                                                        aria-expanded={openActions?.id === cluster.id}
                                                    >
                                                        Actions
                                                        <ChevronDown size={13} className={`transition-transform ${openActions?.id === cluster.id ? 'rotate-180' : ''}`} />
                                                    </button>
                                                    {openActions?.id === cluster.id && createPortal(
                                                        <>
                                                            <div className="fixed inset-0 z-[290]" onClick={() => setOpenActions(null)} />
                                                            <div
                                                                className="fixed z-[300] w-44 overflow-hidden rounded-lg border border-slate-700/70 bg-slate-900 shadow-xl"
                                                                style={{ top: openActions.top + 6, right: openActions.right }}
                                                                role="menu"
                                                            >
                                                                <button
                                                                    type="button"
                                                                    role="menuitem"
                                                                    onClick={() => { setOpenActions(null); onNavigate?.('cluster-monitoring-stack', { clusterId: cluster.id }); }}
                                                                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-slate-200 hover:bg-slate-800 transition-colors"
                                                                >
                                                                    <Webcam size={14} className="shrink-0 text-cyan-400" />
                                                                    Observability
                                                                </button>
                                                                <div className="h-px bg-slate-700/70" />
                                                                <button
                                                                    type="button"
                                                                    role="menuitem"
                                                                    onClick={() => { setOpenActions(null); confirmDelete(cluster); }}
                                                                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-rose-400 hover:bg-rose-500/10 transition-colors"
                                                                >
                                                                    <Trash2 size={14} className="shrink-0 text-rose-400" />
                                                                    Delete cluster
                                                                </button>
                                                            </div>
                                                        </>,
                                                        document.body
                                                    )}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        )}
                    </div>
                </section>

                {selectedId && <>
                    <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-4 xl:grid-rows-2">
                        <StatCard compact icon={<Server size={16} />} title="Selected cluster" value={selectedCluster?.name || selectedId} details={[{ label: 'ID', value: selectedId }]} className="md:col-span-2 xl:col-span-1 xl:row-span-2 h-full" />
                        <StatCard compact icon={<Server size={16} />} title="Nodes" value={`${nodesReady}/${nodesTotal}`} tone={nodesTone} className="h-full" />
                        <StatCard compact icon={<Cpu size={16} />} title="CPU" value={`${formatCores(hardware.cpuCores)} cores`} tone={cpuTone} className="h-full" />
                        <StatCard compact icon={<MemoryStick size={16} />} title="Memory" value={formatBytes(hardware.memoryBytes)} tone={memoryTone} className="h-full" />
                        <StatCard compact icon={<Gpu size={16} />} title="GPU" value={hardware.gpuCount ?? 0} tone={gpuTone} className="h-full" />
                        <StatCard compact icon={<CheckCircle2 size={16} />} title="Intel device plugin" value={`${components.intelDevicePlugin?.ready ?? 0}/${components.intelDevicePlugin?.desired ?? 0}`} tone={pluginTone} className="h-full" aside={components.intelDevicePlugin?.status && <StatusChip status={components.intelDevicePlugin.status} />} />
                        <StatCard compact icon={<CheckCircle2 size={16} />} title="Monitoring" value={`${components.monitoring?.ready ?? 0}/${components.monitoring?.desired ?? 0}`} tone={monitoringTone} className="h-full" aside={components.monitoring?.status && <StatusChip status={components.monitoring.status} />} />
                    </section>

                    <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                        <div className="relative p-6">
                            <SectionLabel>Kubernetes nodes</SectionLabel>
                            <div className="mt-2 overflow-x-auto rounded-xl border border-slate-800/60">
                                <table className="w-full min-w-[52rem] text-left text-sm">
                                    <thead className="bg-slate-950/60 text-slate-400">
                                        <tr>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Node</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Status</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">CPU</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Memory</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">GPU</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Kubelet</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">OS image</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-800/70">
                                        {nodes.map((node) => (
                                            <tr key={node.name} className="transition-colors hover:bg-slate-800/40">
                                                <td className="px-5 py-3 font-mono text-xs text-slate-200">{node.name}</td>
                                                <td className="px-5 py-3"><StatusChip status={node.ready ? 'ready' : 'failed'} label={node.ready ? 'Ready' : 'Not ready'} /></td>
                                                <td className="px-5 py-3 text-slate-300">{formatCores(node.cpu)}</td>
                                                <td className="px-5 py-3 text-slate-300">{formatBytes(node.memoryBytes)}</td>
                                                <td className="px-5 py-3 text-slate-300">{node.gpu ? node.gpuCount || 'Yes' : '—'}</td>
                                                <td className="px-5 py-3 text-slate-400">{node.version}</td>
                                                <td className="px-5 py-3 text-slate-400">{node.osImage}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {!nodes.length && <p className="px-5 py-5 text-sm text-slate-500">No Kubernetes nodes reported.</p>}
                        </div>
                    </section>

                    <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                        <div className="relative p-6">
                            <SectionLabel>Deployments</SectionLabel>
                            <p className="mt-1 text-xs text-slate-500">Namespaces beginning with <code className="font-mono text-[11px] text-cyan-300">llm-d-bench-</code></p>
                            {!namespaces.length ? (
                                <p className="p-5 text-sm text-slate-500">No llm-d-bench namespaces found on this cluster.</p>
                            ) : (
                                <div className="mt-3 divide-y divide-slate-800/70">
                                    {namespaces.map((namespace) => (
                                        <article key={namespace.name} className="py-5 first:pt-0">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <h3 className="font-mono text-sm text-slate-200">{namespace.name}</h3>
                                                <Badge tone="success" size="sm">{namespace.ready} ready replica{namespace.ready === 1 ? '' : 's'}</Badge>
                                            </div>
                                            {namespace.deployments.length ? (
                                                <div className="mt-3 overflow-x-auto">
                                                    <table className="w-full min-w-[28rem] text-left text-xs">
                                                        <thead className="text-slate-500">
                                                            <tr>
                                                                <th className="pb-2 text-[10px] font-semibold uppercase tracking-wider">Deployment</th>
                                                                <th className="pb-2 text-[10px] font-semibold uppercase tracking-wider">Desired</th>
                                                                <th className="pb-2 text-[10px] font-semibold uppercase tracking-wider">Ready</th>
                                                                <th className="pb-2 text-[10px] font-semibold uppercase tracking-wider">Available</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody className="divide-y divide-slate-800/70">
                                                            {namespace.deployments.map((deployment) => (
                                                                <tr key={deployment.name}>
                                                                    <td className="py-2 font-mono text-slate-200">{deployment.name}</td>
                                                                    <td className="py-2 text-slate-400">{deployment.desired}</td>
                                                                    <td className="py-2 text-emerald-400">{deployment.ready}</td>
                                                                    <td className="py-2 text-slate-400">{deployment.available}</td>
                                                                </tr>
                                                            ))}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            ) : (
                                                <p className="mt-2 text-xs text-slate-500">No deployments in this namespace.</p>
                                            )}
                                        </article>
                                    ))}
                                </div>
                            )}
                        </div>
                    </section>
                </>}

        <Modal
            isOpen={showCreate}
            onClose={() => setShowCreate(false)}
            title="Create cluster"
            size="md"
            footer={<>
                <Button variant="secondary" onClick={() => setShowCreate(false)}>Cancel</Button>
                <Button type="submit" form="cluster-create-form" isLoading={creating} disabled={!form.name.trim() || !form.file}>Create</Button>
            </>}
        >
            <form id="cluster-create-form" onSubmit={submitCreate} className="space-y-4">
                <div>
                    <Label htmlFor="cluster-name">Cluster name</Label>
                    <Input id="cluster-name" value={form.name} onChange={(event) => setForm((state) => ({ ...state, name: event.target.value }))} required autoFocus placeholder="my-cluster" />
                </div>
                <div>
                    <Label htmlFor="cluster-description">Description</Label>
                    <Textarea id="cluster-description" value={form.description} onChange={(event) => setForm((state) => ({ ...state, description: event.target.value }))} rows={3} placeholder="Optional description" />
                </div>
                <div>
                    <Label>Kubeconfig file</Label>
                    <div className="flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
                        <Upload size={15} className="shrink-0 text-slate-400 dark:text-slate-500" />
                        <span className="flex-1 truncate text-sm text-theme-muted">{form.file ? form.file.name : 'Choose a kubeconfig file'}</span>
                        <input type="file" required onChange={(event) => setForm((state) => ({ ...state, file: event.target.files?.[0] || null }))} className="hidden" id="kubeconfig-file" />
                        <label htmlFor="kubeconfig-file" className="cursor-pointer rounded-md border border-emerald-500/40 px-2 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10">Browse</label>
                    </div>
                </div>
                {createError && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">{createError}</p>}
            </form>
            </Modal>

            <Modal
                isOpen={!!deleteTarget}
                onClose={() => !deleting && setDeleteTarget(null)}
                title="Delete cluster"
                size="sm"
                footer={<>
                    <Button variant="secondary" onClick={() => setDeleteTarget(null)} disabled={deleting}>Cancel</Button>
                    <Button variant="danger" onClick={submitDelete} isLoading={deleting}>Delete</Button>
                </>}
            >
                <div className="space-y-3">
                    <p className="text-sm text-slate-300">
                        Delete <span className="font-semibold text-slate-100">{deleteTarget?.name || deleteTarget?.id}</span>?
                        Its kubeconfig and metadata will be permanently removed.
                    </p>
                    {deleteError && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">{deleteError}</p>}
                </div>
            </Modal>
            </main>
        </div>
    );
}
