import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Activity, AlertCircle, BarChart3, Boxes, Check, ChevronDown, Copy, Cpu, GitBranch, Gpu, Loader2, MemoryStick, MoreVertical, Network, PanelLeftClose, PanelLeftOpen, Pause, Play, Plus, RefreshCw, Rocket, Server, Trash2, Upload, Webcam } from 'lucide-react';
import { Button, EmptyState, Input, Label, Modal, SectionLabel, Select, Textarea, ModuleHeader, ModulePage } from './ui';
import { getClusterDeploymentMonitoring, manageDeploymentMonitoring } from './ClusterMonitoringStack/clusterMonitoringStackBackend';
import { getClusterStackLinks } from './ClusterMonitoringStack/clusterMonitoringStackBackend';
import { connectDeploymentExecution } from './OptimizationWorkspace/remoteDeployBackend';

const CENTRAL_NAMESPACE = 'llm-d-monitoring';
const GRAFANA_PERFORMANCE_DASHBOARD = '/d/llm-d-performance/llm-d-performance-dashboard';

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

function splitMetricValue(value) {
    const text = String(value ?? '');
    const match = text.match(/^([\d.]+)\s+(.+)$/);
    return match ? { value: match[1], unit: match[2] } : { value: text, unit: '' };
}

function formatUsagePercent(value) {
    return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(value % 1 === 0 ? 0 : 1)}%` : '—';
}

function UtilizationBar({ capacity, value }) {
    const hasValue = typeof value === 'number' && Number.isFinite(value);
    const width = hasValue ? Math.min(100, Math.max(0, value)) : 0;
    return (
        <div className="min-w-[8rem]">
            <div className="flex items-center justify-between gap-2 text-[10px] font-medium text-slate-400">
                <span className="truncate text-slate-300">{capacity}</span>
                <span>{formatUsagePercent(value)}</span>
            </div>
            <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div
                    className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-emerald-400 transition-[width]"
                    style={{ width: `${width}%` }}
                />
            </div>
        </div>
    );
}

function formatCores(value) {
    if (value == null || Number.isNaN(Number(value))) return '0';
    const num = Number(value);
    return Number.isInteger(num) ? String(num) : String(Math.round(num * 100) / 100);
}

function componentMetricStatus(status) {
    switch (status) {
        case 'ready':
            return { status: 'ready', label: 'Ready' };
        case 'external':
            return { status: 'external', label: 'External' };
        case 'installing':
        case 'progressing':
            return { status, label: status === 'installing' ? 'Installing' : 'Progressing' };
        case 'absent':
            return { status: 'absent', label: 'Not installed' };
        case 'degraded':
        case 'unreachable':
        case 'failed':
            return { status, label: status.charAt(0).toUpperCase() + status.slice(1) };
        default:
            return { status: 'neutral', label: status || 'Unknown' };
    }
}

function monitoringChip(status) {
    switch (status) {
        case 'enabled':
            return { status: 'ready', label: 'Enabled' };
        case 'disabled':
            return { status: 'inactive', label: 'Disabled' };
        case 'absent':
            return { status: 'absent', label: 'Not installed' };
        case 'unreachable':
            return { status: 'unreachable', label: 'Unreachable' };
        default:
            return { status: 'neutral', label: status || 'Unknown' };
    }
}

function MonitoringMenuItem({ onClick, disabled, icon, label, danger = false }) {
    return (
        <button
            type="button"
            role="menuitem"
            onClick={onClick}
            disabled={disabled}
            className={`flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                danger ? 'text-rose-400 hover:bg-rose-500/10' : 'text-slate-200 hover:bg-slate-800'
            }`}
        >
            {icon}
            {label}
        </button>
    );
}

function statusDotClass(status) {
    return {
        ready: 'bg-emerald-400',
        external: 'bg-sky-400',
        installing: 'bg-amber-400',
        progressing: 'bg-amber-400',
        pending: 'bg-amber-400',
        absent: 'bg-amber-400',
        degraded: 'bg-red-400',
        unreachable: 'bg-red-400',
        failed: 'bg-red-400',
        inactive: 'bg-slate-500',
        neutral: 'bg-slate-500',
    }[status] || 'bg-slate-500';
}

function MetricStatusLabel({ status, label }) {
    return (
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[10px] font-bold uppercase tracking-wider text-slate-400">
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(status)}`} aria-hidden="true" />
            {label}
        </span>
    );
}

function ClusterMetricCard({ icon, title, value, unit, status, usagePercent, showUsageBar = false }) {
    const hasUsage = typeof usagePercent === 'number' && Number.isFinite(usagePercent);
    const usageWidth = hasUsage ? Math.min(100, Math.max(0, usagePercent)) : 0;
    return (
        <div className="flex h-full flex-col gap-3 rounded-xl border border-slate-700/60 bg-slate-800/60 p-4 text-left shadow-lg backdrop-blur-xl">
            <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-400">
                    <span className="shrink-0 text-slate-400">{icon}</span>
                    <span className="truncate">{title}</span>
                </div>
                <MetricStatusLabel status={status.status} label={status.label} />
            </div>
            <h3 className="truncate text-3xl font-bold leading-none text-white">
                {value}
                {unit && <span className="ml-1 align-baseline text-sm font-semibold text-slate-400">{unit}</span>}
            </h3>
            {usagePercent !== undefined && (
                <div className="mt-auto space-y-1">
                    <p className="text-right text-[10px] font-medium uppercase tracking-wider text-slate-500">
                        Usage {formatUsagePercent(usagePercent)}
                    </p>
                    {showUsageBar && (
                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-900/80">
                            <div
                                className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-emerald-400 transition-[width]"
                                style={{ width: `${usageWidth}%` }}
                            />
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}

const MONITORING_TONE_CLASSES = {
    ready: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20',
    inactive: 'border-slate-700 bg-slate-800 text-slate-400 hover:bg-slate-800/60',
    absent: 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20',
    unreachable: 'border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20',
    neutral: 'border-slate-700 bg-slate-800 text-slate-400 hover:bg-slate-800/60',
};

function deploymentChip(status) {
    switch (status) {
        case 'ready':
            return { status: 'ready', label: 'Ready' };
        case 'failed':
            return { status: 'failed', label: 'Failed' };
        case 'cancelled':
            return { status: 'failed', label: 'Cancelled' };
        case 'deploying':
            return { status: 'installing', label: 'Deploying' };
        case 'rendering':
            return { status: 'installing', label: 'Rendering' };
        case 'queued':
            return { status: 'pending', label: 'Queued' };
        case 'stopped':
            return { status: 'neutral', label: 'Stopped' };
        case 'cleaned':
        case 'cleaned_up':
            return { status: 'neutral', label: 'Cleaned' };
        default:
            return { status: 'neutral', label: status || 'Unknown' };
    }
}

export default function OptimizationClusterOverview({ onNavigate, onToggleMobileNav }) {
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
    const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState('');
    const [deployments, setDeployments] = useState([]);
    const [copiedEndpoint, setCopiedEndpoint] = useState('');
    const [connectingEndpoint, setConnectingEndpoint] = useState('');
    const [connectEndpointError, setConnectEndpointError] = useState('');
    const [deploymentMonitoring, setDeploymentMonitoring] = useState({ items: [] });
    const [monitoringAction, setMonitoringAction] = useState('');
    const [monitoringError, setMonitoringError] = useState('');
    const [openingLink, setOpeningLink] = useState(null);
    const [linksError, setLinksError] = useState('');
    const [openMonitoringMenu, setOpenMonitoringMenu] = useState(null);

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
        if (!selectedId) { setDeployments([]); return undefined; }
        let cancelled = false;
        const poll = async () => {
            try {
                const payload = await request(`/api/v1/deployments/cluster/${encodeURIComponent(selectedId)}`);
                if (!cancelled) setDeployments(Array.isArray(payload) ? payload : []);
            } catch {
                if (!cancelled) setDeployments([]);
            }
        };
        poll();
        const interval = window.setInterval(poll, 5000);
        return () => { cancelled = true; window.clearInterval(interval); };
    }, [selectedId]);

    useEffect(() => {
        if (!selectedId) { setDeploymentMonitoring({ items: [] }); return undefined; }
        let cancelled = false;
        const poll = async () => {
            try {
                const payload = await getClusterDeploymentMonitoring(selectedId);
                if (!cancelled) { setDeploymentMonitoring(payload || { items: [] }); setMonitoringError(''); }
            } catch (nextError) {
                if (!cancelled) { setDeploymentMonitoring({ items: [] }); setMonitoringError(nextError.message); }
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
    const hardware = kubernetes.hardware || {};
    const availableDeployments = deployments.filter((deployment) => deployment.status === 'ready');
    const monitoringByDeployment = (deploymentMonitoring.items || []).reduce((acc, item) => {
        acc[item.execution_id] = item;
        return acc;
    }, {});
    const monitoringStackReady = deploymentMonitoring.stack_ready !== false && deploymentMonitoring.cluster_reachable !== false;

    const runMonitoringAction = async (deployment, action) => {
        const key = `${deployment.execution_id}:${action}`;
        setMonitoringAction(key);
        setMonitoringError('');
        try {
            await manageDeploymentMonitoring(deployment.execution_id, action, { clusterId: selectedId });
            const payload = await getClusterDeploymentMonitoring(selectedId);
            setDeploymentMonitoring(payload || { items: [] });
        } catch (nextError) {
            setMonitoringError(nextError.message);
        } finally {
            setMonitoringAction((current) => (current === key ? '' : current));
        }
    };

    const openStackLink = async (kind, deployment) => {
        setOpeningLink(kind);
        setLinksError('');
        try {
            const payload = await getClusterStackLinks(CENTRAL_NAMESPACE, { clusterId: selectedId });
            const link = (payload?.links || []).find((entry) => entry.kind === kind);
            if (!link?.available || !link.local_port) {
                setLinksError(link?.message || `${kind} dashboard is not available`);
                return;
            }
            const host = window.location.hostname;
            let target = `http://${host}:${link.local_port}`;
            if (kind === 'grafana') {
                const path = link.dashboard_path || GRAFANA_PERFORMANCE_DASHBOARD;
                const params = new URLSearchParams();
                if (deployment?.namespace) params.set('var-namespace', deployment.namespace);
                const query = params.toString();
                target = `http://${host}:${link.local_port}${path}${query ? `?${query}` : ''}`;
            } else if (link.dashboard_path) {
                target = `http://${host}:${link.local_port}${link.dashboard_path}`;
            }
            window.open(target, '_blank', 'noopener,noreferrer');
        } catch (nextError) {
            setLinksError(nextError.message || `Unable to open ${kind} dashboard`);
        } finally {
            setOpeningLink(null);
        }
    };
    const copyEndpoint = async (value) => {
        try {
            await navigator.clipboard.writeText(value);
        } catch {
            const textarea = document.createElement('textarea');
            textarea.value = value;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            document.execCommand('copy');
            textarea.remove();
        }
        setCopiedEndpoint(value);
        window.setTimeout(() => setCopiedEndpoint((current) => (current === value ? '' : current)), 2000);
    };
    const connectLocalEndpoint = async (executionId) => {
        if (!executionId) return;
        setConnectingEndpoint(executionId);
        setConnectEndpointError('');
        try {
            const result = await connectDeploymentExecution(executionId);
            const forwarded = result?.forwarded_endpoint || result?.endpoint;
            if (forwarded) {
                setDeployments((current) => current.map((item) => (
                    item.execution_id === executionId ? { ...item, forwarded_endpoint: forwarded } : item
                )));
            }
        } catch (error) {
            setConnectEndpointError(error.message || 'Unable to connect to deployment endpoint');
        } finally {
            setConnectingEndpoint('');
        }
    };
    const nodesReady = nodes.filter((node) => node.ready).length;
    const nodesTotal = nodes.length;
    const workersMetric = nodesTotal === 0
        ? { status: 'absent', label: 'No workers' }
        : nodesReady === nodesTotal
            ? { status: 'ready', label: 'Ready' }
            : { status: 'failed', label: 'Not ready' };
    const cpuMetric = (hardware.cpuCores ?? 0) > 0
        ? { status: 'ready', label: 'Available' }
        : { status: 'failed', label: 'Unavailable' };
    const memoryMetric = (hardware.memoryBytes ?? 0) > 0
        ? { status: 'ready', label: 'Available' }
        : { status: 'failed', label: 'Unavailable' };
    const gpuMetric = (hardware.gpuCount ?? 0) > 0
        ? { status: 'ready', label: 'Available' }
        : { status: 'inactive', label: 'None' };
    const vramMetric = (hardware.vramBytes ?? 0) > 0
        ? { status: 'ready', label: 'Available' }
        : { status: 'inactive', label: 'Unknown' };
    const monitoringMetric = componentMetricStatus(components.monitoring?.status);
    const memoryDisplay = splitMetricValue(formatBytes(hardware.memoryBytes));
    const vramDisplay = splitMetricValue(formatBytes(hardware.vramBytes));
    const readyClusters = clusters.filter((cluster) => cluster.ready);
    const selectedCluster = readyClusters.find((cluster) => cluster.id === selectedId) || overview?.cluster || null;
    const searchQuery = clusterSearch.trim().toLowerCase();
    const filteredClusters = searchQuery
        ? clusters.filter((cluster) => (cluster.name || '').toLowerCase().includes(searchQuery))
        : clusters;
    const orderedClusters = [...filteredClusters].sort((a, b) => (a.id === selectedId ? -1 : b.id === selectedId ? 1 : 0));

    return (
        <ModulePage>
                <ModuleHeader
                    icon={Network}
                    title="Clusters"
                    description="Register Kubernetes clusters and keep their connectivity, capacity, and readiness up to date."
                    onToggleMobileNav={onToggleMobileNav}
                    className="mb-6"
                    actions={
                        <Button variant="secondary" size="icon" onClick={() => loadClusters()} disabled={clustersLoading} title="Refresh" aria-label="Refresh cluster list">
                            <RefreshCw className={clustersLoading ? 'animate-spin' : ''} size={16} />
                        </Button>
                    }
                />
                {selectedId && (
                    <div className="mb-6 flex w-full items-end justify-between gap-4">
                        <Button variant="secondary" size="icon" onClick={() => setSidebarCollapsed((current) => !current)} title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
                            {sidebarCollapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
                        </Button>
                        <div className="min-w-0 text-right">
                            <h3 className="truncate text-3xl font-bold text-white">{selectedCluster?.name || selectedId}</h3>
                            {selectedCluster?.description && <p className="mt-2 text-sm text-slate-400">{selectedCluster.description}</p>}
                        </div>
                    </div>
                )}
                <div className={`grid gap-6 ${sidebarCollapsed ? 'lg:grid-cols-1' : 'lg:grid-cols-[260px_1fr]'}`}>
                    {!sidebarCollapsed && <aside className="space-y-6">
                        <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 p-6 shadow-2xl backdrop-blur-xl">
                            <div className="flex items-center gap-2 text-cyan-400 font-semibold text-xs mb-3">
                                <Upload size={16} />
                                <span className="tracking-wide">Target cluster</span>
                            </div>
                            <div className="flex flex-col gap-2">
                                <Select
                                    id="overview-cluster"
                                    value={selectedId}
                                    onChange={(event) => setSelectedId(event.target.value)}
                                    disabled={!readyClusters.length}
                                >
                                    {!readyClusters.length && <option value="">No ready clusters</option>}
                                    {readyClusters.map((cluster) => (
                                        <option key={cluster.id} value={cluster.id}>{cluster.name || cluster.id}</option>
                                    ))}
                                </Select>
                                <Button
                                    variant="sky"
                                    size="md"
                                    className="shrink-0"
                                    disabled={!selectedId}
                                    onClick={() => onNavigate?.('optimization-deploy')}
                                >
                                    Plan &amp; Deploy
                                </Button>
                            </div>
                        </section>

                <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                    <div className="relative p-6">
                        <SectionLabel>{`Clusters (${clusters.length})`}</SectionLabel>
                        <div className="mt-3 flex items-center gap-2">
                            <Input
                                value={clusterSearch}
                                onChange={(event) => setClusterSearch(event.target.value)}
                                placeholder="Search cluster name…"
                                aria-label="Search clusters by name"
                                className="flex-1 py-1.5 text-xs"
                            />
                            <Button variant="sky" size="sm" onClick={openCreate}><Plus size={14} />Add</Button>
                        </div>
                        {!clusters.length && !clustersLoading ? (
                            <EmptyState
                                icon={<Server size={28} />}
                                title="No clusters yet"
                                message="Upload a kubeconfig to manage your first cluster."
                                action={<Button variant="sky" size="sm" onClick={openCreate}><Plus size={14} />Add</Button>}
                            />
                        ) : !filteredClusters.length ? (
                            <p className="mt-4 rounded-xl border border-slate-800/60 bg-slate-950/40 px-5 py-6 text-center text-sm text-slate-500">
                                No clusters match “{clusterSearch.trim()}”.
                            </p>
                        ) : (
                            <div className="mt-4 space-y-2">
                                {orderedClusters.map((cluster) => {
                                    const isSelected = cluster.id === selectedId;
                                    return (
                                        <div
                                            key={cluster.id}
                                            role="button"
                                            tabIndex={0}
                                            onClick={() => setSelectedId(cluster.id)}
                                            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(cluster.id); } }}
                                            className={`cursor-pointer rounded-xl border transition-all p-3 ${isSelected ? 'bg-slate-800 border-cyan-500 shadow-md shadow-cyan-950/50 text-white' : 'bg-slate-950/50 border-slate-800/80 text-slate-300 hover:bg-slate-800/60 hover:border-slate-700'}`}
                                        >
                                            <div className="flex items-center justify-between gap-3">
                                                <div className="flex min-w-0 items-center gap-2">
                                                    <span
                                                        className={`h-2 w-2 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(cluster.ready ? 'ready' : 'failed')}`}
                                                        title={cluster.ready ? 'Ready' : 'Not ready'}
                                                        aria-label={cluster.ready ? 'Ready' : 'Not ready'}
                                                    />
                                                    <span className="font-bold text-xs font-sans text-slate-100 truncate" title={cluster.description || cluster.name}>{cluster.name}</span>
                                                </div>
                                                <div className="flex items-center gap-2 shrink-0">
                                                    <button
                                                        type="button"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            const rect = event.currentTarget.getBoundingClientRect();
                                                            setOpenActions((current) => (current?.id === cluster.id ? null : { id: cluster.id, top: rect.bottom, right: window.innerWidth - rect.right }));
                                                        }}
                                                        className="inline-flex items-center justify-center rounded-lg border border-slate-700/70 bg-slate-900/40 p-1.5 text-slate-300 hover:bg-slate-800/60 transition-colors"
                                                        aria-haspopup="menu"
                                                        aria-expanded={openActions?.id === cluster.id}
                                                        aria-label="Actions"
                                                    >
                                                        <MoreVertical size={15} />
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
                                                </div>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </section>
                    </aside>}
                    <div className="space-y-6 min-w-0">
                {error && (
                    <div role="alert" className="rounded-2xl border border-red-500/30 bg-red-500/10 px-5 py-4 text-sm text-red-300 flex items-start gap-2">
                        <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                        <span>{error}</span>
                    </div>
                )}

                {selectedId && <>
                    <section className="flex flex-col gap-3">
                        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                            <ClusterMetricCard icon={<Server size={13} />} title="Workers" value={nodesReady} unit={`/ ${nodesTotal}`} status={workersMetric} />
                            <ClusterMetricCard icon={<Cpu size={13} />} title="CPU" value={formatCores(hardware.cpuCores)} unit="cores" status={cpuMetric} usagePercent={hardware.cpuUsagePercent} showUsageBar />
                            <ClusterMetricCard icon={<MemoryStick size={13} />} title="Memory" value={memoryDisplay.value} unit={memoryDisplay.unit} status={memoryMetric} usagePercent={hardware.memoryUsagePercent} showUsageBar />
                            <ClusterMetricCard icon={<Gpu size={13} />} title="GPU" value={hardware.gpuCount ?? 0} status={gpuMetric} usagePercent={hardware.gpuUsagePercent} showUsageBar />
                            <ClusterMetricCard icon={<MemoryStick size={13} />} title="VRAM" value={vramDisplay.value} unit={vramDisplay.unit} status={vramMetric} usagePercent={hardware.vramUsagePercent} showUsageBar />
                            <ClusterMetricCard icon={<Activity size={13} />} title="Monitoring" value={components.monitoring?.ready ?? 0} unit={`/ ${components.monitoring?.desired ?? 0}`} status={monitoringMetric} />
                        </div>
                    </section>

                    <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                        <div className="relative p-6">
                            <SectionLabel>{`Workers (${nodesTotal})`}</SectionLabel>
                            <div className="mt-2 overflow-x-auto rounded-xl border border-slate-800/60">
                                <table className="w-full min-w-[56rem] text-left text-sm">
                                    <thead className="bg-slate-950/60 text-slate-400">
                                        <tr>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Node</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">CPU</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Memory</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">GPU</th>
                                            <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">VRAM</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-800/70">
                                        {nodes.map((node) => (
                                            <tr key={node.name} className="transition-colors hover:bg-slate-800/40">
                                                <td className="px-5 py-3 font-mono text-xs text-slate-200">
                                                    <span className="inline-flex items-center gap-2">
                                                        <span
                                                            className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(node.ready ? 'ready' : 'failed')}`}
                                                            title={node.ready ? 'Ready' : 'Not ready'}
                                                            aria-label={node.ready ? 'Ready' : 'Not ready'}
                                                        />
                                                        {node.name}
                                                    </span>
                                                </td>
                                                <td className="px-5 py-3"><UtilizationBar capacity={`${formatCores(node.cpu)} cores`} value={node.cpuUsagePercent} /></td>
                                                <td className="px-5 py-3"><UtilizationBar capacity={formatBytes(node.memoryBytes)} value={node.memoryUsagePercent} /></td>
                                                <td className="px-5 py-3"><UtilizationBar capacity={node.gpu ? `${node.gpuCount || 0} GPU` : '—'} value={node.gpuUsagePercent} /></td>
                                                <td className="px-5 py-3"><UtilizationBar capacity={formatBytes(node.vramBytes)} value={node.vramUsagePercent} /></td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {!nodes.length && <p className="px-5 py-5 text-sm text-slate-500">No workers reported.</p>}
                        </div>
                    </section>

                    <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 shadow-2xl backdrop-blur-xl">
                        <div className="relative p-6">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <SectionLabel>Available deployments{availableDeployments.length > 0 ? ` (${availableDeployments.length})` : ''}</SectionLabel>
                            </div>
                            {!availableDeployments.length ? (
                                <EmptyState
                                    className="bg-slate-900/40 border border-slate-800/80 rounded-2xl backdrop-blur-sm mt-4"
                                    icon={
                                        <div className="p-3 bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 rounded-full">
                                            <Boxes className="w-8 h-8" />
                                        </div>
                                    }
                                    title="No available deployments"
                                    message="Ready deployments for this cluster will appear here once a deploy completes."
                                />
                            ) : (
                                <div className="mt-2 space-y-4">
                                    {!monitoringStackReady && (
                                        <p role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
                                            The cluster monitoring stack is not installed, so deployment metrics cannot be scraped yet.
                                            Install it from the cluster Observability panel before enabling deployment monitoring.
                                        </p>
                                    )}
                                    {monitoringError && (
                                        <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">
                                            {monitoringError}
                                        </p>
                                    )}
                                    {linksError && (
                                        <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">
                                            {linksError}
                                        </p>
                                    )}
                                    {connectEndpointError && (
                                        <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">
                                            {connectEndpointError}
                                        </p>
                                    )}
                                    <div className="overflow-x-auto rounded-xl border border-slate-800/60">
                                        <table className="w-full min-w-[58rem] text-left text-sm">
                                            <thead className="bg-slate-950/60 text-slate-400">
                                                <tr>
                                                    <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Deployment</th>
                                                    <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Namespace</th>
                                                    <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Endpoint</th>
                                                    <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Local endpoint</th>
                                                    <th className="px-5 py-3 text-[10px] font-semibold uppercase tracking-wider">Monitoring</th>
                                                </tr>
                                            </thead>
                                            <tbody className="divide-y divide-slate-800/70">
                                                        {availableDeployments.map((deployment) => {
                                                            const chip = deploymentChip(deployment.status);
                                                            const mon = monitoringByDeployment[deployment.execution_id] || {};
                                                            const monChip = monitoringChip(mon.status);
                                                            const actionKey = `${deployment.execution_id}:`;
                                                            const installingEnabled = monitoringStackReady && mon.status !== 'enabled';
                                                            return (
                                                                <tr key={deployment.execution_id || `${deployment.run_id}-${deployment.case_id}`} className="transition-colors hover:bg-slate-800/40">
                                                                    <td className="px-5 py-3 font-mono text-xs text-slate-200">
                                                                        <span className="inline-flex items-center gap-2">
                                                                            <span
                                                                                className={`h-1.5 w-1.5 shrink-0 rounded-full motion-safe:animate-pulse [animation-duration:2.4s] ${statusDotClass(chip.status)}`}
                                                                                title={chip.label}
                                                                                aria-label={chip.label}
                                                                            />
                                                                            {deployment.display_name || deployment.name || deployment.guide || '—'}
                                                                        </span>
                                                                    </td>
                                                                    <td className="px-5 py-3">
                                                                        {deployment.namespace ? (
                                                                            <div className="flex items-center gap-2">
                                                                                <span className="font-mono text-xs text-slate-400">{deployment.namespace}</span>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => copyEndpoint(deployment.namespace)}
                                                                                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-emerald-500/40 hover:text-slate-100"
                                                                                    title="Copy namespace"
                                                                                >
                                                                                    {copiedEndpoint === deployment.namespace ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                                                                                </button>
                                                                            </div>
                                                                        ) : (
                                                                            <span className="text-slate-500">—</span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-5 py-3">
                                                                        {deployment.endpoint ? (
                                                                            <div className="flex items-center gap-2">
                                                                                <span className="min-w-0 max-w-[14rem] truncate font-mono text-xs text-slate-300" title={deployment.endpoint}>{deployment.endpoint}</span>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => copyEndpoint(deployment.endpoint)}
                                                                                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-emerald-500/40 hover:text-slate-100"
                                                                                    title="Copy endpoint"
                                                                                >
                                                                                    {copiedEndpoint === deployment.endpoint ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                                                                                </button>
                                                                            </div>
                                                                        ) : (
                                                                            <span className="text-slate-500">—</span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-5 py-3">
                                                                        {deployment.forwarded_endpoint ? (
                                                                            <div className="flex items-center gap-2">
                                                                                <span className="min-w-0 max-w-[14rem] truncate font-mono text-xs text-slate-300" title={deployment.forwarded_endpoint}>{deployment.forwarded_endpoint}</span>
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={() => copyEndpoint(deployment.forwarded_endpoint)}
                                                                                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-emerald-500/40 hover:text-slate-100"
                                                                                    title="Copy local endpoint"
                                                                                >
                                                                                    {copiedEndpoint === deployment.forwarded_endpoint ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                                                                                </button>
                                                                            </div>
                                                                        ) : deployment.execution_id ? (
                                                                            <button
                                                                                type="button"
                                                                                onClick={() => connectLocalEndpoint(deployment.execution_id)}
                                                                                disabled={connectingEndpoint === deployment.execution_id}
                                                                                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] font-medium text-slate-300 transition-colors hover:border-emerald-500/40 hover:text-slate-100 disabled:cursor-not-allowed disabled:opacity-50"
                                                                                title="Open a local port-forward to this deployment"
                                                                            >
                                                                                {connectingEndpoint === deployment.execution_id ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                                                                                Connect
                                                                            </button>
                                                                        ) : (
                                                                            <span className="text-slate-500">—</span>
                                                                        )}
                                                                    </td>
                                                                    <td className="px-5 py-3">
                                                                        <div className="relative inline-block">
                                                                                <button
                                                                                    type="button"
                                                                                    onClick={(event) => {
                                                                                        const rect = event.currentTarget.getBoundingClientRect();
                                                                                        setOpenMonitoringMenu((current) => (current?.key === actionKey ? null : { key: actionKey, top: rect.bottom, right: window.innerWidth - rect.right }));
                                                                                    }}
                                                                                    disabled={!!monitoringAction || !!openingLink}
                                                                                    className={`inline-flex w-40 items-center gap-1.5 rounded border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${MONITORING_TONE_CLASSES[monChip.status] || MONITORING_TONE_CLASSES.neutral}`}
                                                                                    aria-haspopup="menu"
                                                                                    aria-expanded={openMonitoringMenu?.key === actionKey}
                                                                                >
                                                                                    <span className="w-1.5 h-1.5 rounded-full bg-current shrink-0" aria-hidden="true" />
                                                                                    <span className="flex-1 whitespace-nowrap text-left">{monChip.label}</span>
                                                                                    {monitoringAction.startsWith(actionKey) || openingLink ? <Loader2 size={12} className="animate-spin opacity-70" /> : <ChevronDown size={12} className="opacity-70" />}
                                                                                </button>
                                                                                {openMonitoringMenu?.key === actionKey && createPortal(
                                                                                    <>
                                                                                        <div className="fixed inset-0 z-[290]" onClick={() => setOpenMonitoringMenu(null)} />
                                                                                        <div className="fixed z-[300] w-44 overflow-hidden rounded-lg border border-slate-700/70 bg-slate-900 shadow-xl" style={{ top: openMonitoringMenu.top + 6, right: openMonitoringMenu.right }} role="menu">
                                                                                            {mon.status === 'enabled' && (
                                                                                                <>
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); openStackLink('grafana', deployment); }}
                                                                                                        disabled={!!openingLink}
                                                                                                        icon={<BarChart3 size={14} className="shrink-0 text-blue-300" />}
                                                                                                        label="Open Grafana"
                                                                                                    />
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); openStackLink('prometheus', deployment); }}
                                                                                                        disabled={!!openingLink}
                                                                                                        icon={<Activity size={14} className="shrink-0 text-orange-300" />}
                                                                                                        label="Open Prometheus"
                                                                                                    />
                                                                                                    <div className="h-px bg-slate-700/70" />
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => {
                                                                                                            setOpenMonitoringMenu(null);
                                                                                                            onNavigate?.('cluster-monitoring-stack', {
                                                                                                                clusterId: selectedId,
                                                                                                                profileDeployment: {
                                                                                                                    execution_id: deployment.execution_id,
                                                                                                                    name: deployment.display_name || deployment.name || deployment.guide || '—',
                                                                                                                    namespace: deployment.namespace,
                                                                                                                },
                                                                                                            });
                                                                                                        }}
                                                                                                        disabled={!!openingLink}
                                                                                                        icon={<GitBranch size={14} className="shrink-0 text-violet-300" />}
                                                                                                        label="Profiling"
                                                                                                    />
                                                                                                    <div className="h-px bg-slate-700/70" />
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); runMonitoringAction(deployment, 'disable'); }}
                                                                                                        disabled={!!monitoringAction}
                                                                                                        icon={<Pause size={14} className="shrink-0 text-slate-300" />}
                                                                                                        label="Disable"
                                                                                                    />
                                                                                                    <div className="h-px bg-slate-700/70" />
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); runMonitoringAction(deployment, 'uninstall'); }}
                                                                                                        disabled={!!monitoringAction}
                                                                                                        icon={<Trash2 size={14} className="shrink-0 text-rose-400" />}
                                                                                                        label="Uninstall"
                                                                                                        danger
                                                                                                    />
                                                                                                </>
                                                                                            )}
                                                                                            {mon.status === 'disabled' && (
                                                                                                <>
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); runMonitoringAction(deployment, 'enable'); }}
                                                                                                        disabled={!installingEnabled || !!monitoringAction}
                                                                                                        icon={<Play size={14} className="shrink-0 text-emerald-400" />}
                                                                                                        label="Enable"
                                                                                                    />
                                                                                                    <div className="h-px bg-slate-700/70" />
                                                                                                    <MonitoringMenuItem
                                                                                                        onClick={() => { setOpenMonitoringMenu(null); runMonitoringAction(deployment, 'uninstall'); }}
                                                                                                        disabled={!!monitoringAction}
                                                                                                        icon={<Trash2 size={14} className="shrink-0 text-rose-400" />}
                                                                                                        label="Uninstall"
                                                                                                        danger
                                                                                                    />
                                                                                                </>
                                                                                            )}
                                                                                            {mon.status !== 'enabled' && mon.status !== 'disabled' && (
                                                                                                <MonitoringMenuItem
                                                                                                    onClick={() => { setOpenMonitoringMenu(null); runMonitoringAction(deployment, 'install'); }}
                                                                                                    disabled={!installingEnabled || !!monitoringAction}
                                                                                                    icon={<Rocket size={14} className="shrink-0 text-cyan-400" />}
                                                                                                    label="Install"
                                                                                                />
                                                                                            )}
                                                                                        </div>
                                                                                    </>,
                                                                                    document.body
                                                                                )}
                                                                            </div>
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            </div>
                                </div>
                            )}
                        </div>
                    </section>
                </>}
                    </div>
                </div>

        <Modal
            isOpen={showCreate}
            onClose={() => setShowCreate(false)}
            title="Add an existing k8s cluster"
            size="md"
            footer={<>
                <Button variant="secondary" onClick={() => setShowCreate(false)}>Cancel</Button>
                <Button variant="sky" type="submit" form="cluster-create-form" isLoading={creating} disabled={!form.name.trim() || !form.file}>Create</Button>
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
        </ModulePage>
    );
}
