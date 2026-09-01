// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import React, { useEffect, useState } from 'react';
import {
    Activity,
    AlertTriangle,
    AlertOctagon,
    BarChart3,
    Boxes,
    CheckCircle2,
    CloudCog,
    Cpu,
    RefreshCw,
    Rocket,
    ShieldCheck,
    Sparkles,
    Upload,
    Webcam,
    X,
} from 'lucide-react';
import { Badge, Button, EmptyState, Input, Label, LoadingState, SectionLabel, Select, WellLitHeader } from '../ui';
import { cn } from '../../utils/cn';
import { AcceleratorObservabilityPanel } from './AcceleratorObservabilityPanel';
import { DeploymentObservabilityPanel } from './DeploymentObservabilityPanel';
import { DeploymentProfilingPanel } from './DeploymentProfilingPanel';
import { ClusterStackComponentTable } from './ClusterStackComponentTable';
import { ClusterStackOperationProgress } from './ClusterStackOperationProgress';
import { ClusterStackSummary } from './ClusterStackSummary';
import { InstallClusterStackModal } from './InstallClusterStackModal';
import { getClusterStackLinks, getClusterStackOperation } from './clusterMonitoringStackBackend';
import { useClusterMonitoringStackStatus } from './useClusterMonitoringStackStatus';

const DEFAULT_NAMESPACE = 'llm-d-monitoring';
const ACTIVE_OPERATION_STATUSES = new Set(['queued', 'running']);

const SERVICE_TABS = [
    { value: 'cluster', label: 'Cluster', icon: CloudCog },
    { value: 'accelerator', label: 'Accelerators', icon: Cpu },
    { value: 'deployment', label: 'Deployments', icon: Rocket },
];

export default function ClusterMonitoringStackDashboard({ onNavigateBack, onToggleMobileNav, initialClusterId, initialProfileDeployment }) {
    const [namespaceInput, setNamespaceInput] = useState(DEFAULT_NAMESPACE);
    const [namespace, setNamespace] = useState(DEFAULT_NAMESPACE);
    const [clusters, setClusters] = useState([]);
    const [clusterId, setClusterId] = useState('');
    const [clustersError, setClustersError] = useState(null);
    const [installOpen, setInstallOpen] = useState(false);
    const [reinstallMode, setReinstallMode] = useState(false);
    const [activeServiceTab, setActiveServiceTab] = useState('cluster');
    const [profilingDeployment, setProfilingDeployment] = useState(null);
    const [operation, setOperation] = useState(null);
    const [operationError, setOperationError] = useState(null);
    const [installSuccess, setInstallSuccess] = useState(null);
    const [completedOperationId, setCompletedOperationId] = useState(null);
    const [openingLink, setOpeningLink] = useState(null);
    const [linksError, setLinksError] = useState(null);
    const status = useClusterMonitoringStackStatus(namespace, clusterId);
    const refreshStatus = status.refresh;
    const snapshot = status.data;
    const snapshotOperationId = snapshot?.active_operation_id;
    const operationId = operation?.operation_id
        || (snapshotOperationId !== completedOperationId ? snapshotOperationId : null);

    useEffect(() => {
        if (initialProfileDeployment) {
            setActiveServiceTab('deployment');
            setProfilingDeployment(initialProfileDeployment);
        }
    }, [initialProfileDeployment]);

    useEffect(() => {
        if (!operationId || !ACTIVE_OPERATION_STATUSES.has(operation?.status || 'running')) return undefined;
        let cancelled = false;
        let timer = null;
        let controller = null;

        const poll = async () => {
            if (cancelled || document.hidden) return;
            controller?.abort();
            controller = new AbortController();
            try {
                const nextOperation = await getClusterStackOperation(operationId, { signal: controller.signal });
                if (cancelled) return;
                setOperationError(null);
                if (nextOperation.status === 'succeeded' && completedOperationId !== nextOperation.operation_id) {
                    setCompletedOperationId(nextOperation.operation_id);
                    setInstallSuccess({
                        operationId: nextOperation.operation_id,
                        namespace: nextOperation.namespace || namespace,
                    });
                    setOperation(null);
                    refreshStatus();
                    return;
                }
                setOperation(nextOperation);
                if (nextOperation.status === 'failed') return;
            } catch (error) {
                if (error.name !== 'AbortError') setOperationError(error);
            }
            if (!cancelled) timer = window.setTimeout(poll, 2000);
        };

        const onVisibilityChange = () => {
            window.clearTimeout(timer);
            if (document.hidden) controller?.abort();
            else poll();
        };

        poll();
        document.addEventListener('visibilitychange', onVisibilityChange);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
            controller?.abort();
            document.removeEventListener('visibilitychange', onVisibilityChange);
        };
    }, [completedOperationId, namespace, operationId, operation?.status, refreshStatus]);

    useEffect(() => {
        if (!installSuccess) return undefined;
        const timer = window.setTimeout(() => setInstallSuccess(null), 10000);
        return () => window.clearTimeout(timer);
    }, [installSuccess]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            try {
                const token = localStorage.getItem('prism_github_access_token');
                const headers = new Headers();
                if (token) headers.set('X-Prism-Github-Token', token);
                const response = await fetch('/api/cluster/clusters', { headers });
                if (!response.ok) throw new Error(`Cluster list request failed (${response.status})`);
                const payload = await response.json();
                if (cancelled) return;
                const ready = (payload?.items || []).filter((cluster) => cluster.ready);
                setClusters(ready);
                setClustersError(null);
                if (ready.length === 0) {
                    setClusterId('');
                    return;
                }
                const preferred = initialClusterId && ready.some((cluster) => cluster.id === initialClusterId)
                    ? initialClusterId
                    : ready[0].id;
                setClusterId(preferred);
            } catch (error) {
                if (cancelled) return;
                setClusters([]);
                setClusterId('');
                setClustersError(error);
            }
        })();
        return () => { cancelled = true; };
    }, []);

    const applyNamespace = (event) => {
        event.preventDefault();
        const nextNamespace = namespaceInput.trim();
        if (nextNamespace && nextNamespace !== namespace) {
            setOperation(null);
            setOperationError(null);
            setInstallSuccess(null);
            setCompletedOperationId(null);
            setNamespace(nextNamespace);
        } else if (nextNamespace) {
            refreshStatus();
        }
    };

    const openClusterLink = async (kind) => {
        setOpeningLink(kind);
        setLinksError(null);
        try {
            const payload = await getClusterStackLinks(namespace, { clusterId });
            const link = (payload?.links || []).find((entry) => entry.kind === kind);
            if (!link?.available || !link.local_port) {
                setLinksError(link?.message || `${kind} dashboard is not available`);
                return;
            }
            const host = window.location.hostname;
            const target = link.dashboard_path
                ? `http://${host}:${link.local_port}${link.dashboard_path}`
                : `http://${host}:${link.local_port}`;
            window.open(target, '_blank', 'noopener,noreferrer');
        } catch (error) {
            setLinksError(error.message || `Unable to open ${kind} dashboard`);
        } finally {
            setOpeningLink(null);
        }
    };

    const startOperation = (nextOperation) => {
        if (nextOperation.namespace && nextOperation.namespace !== namespace) {
            setNamespaceInput(nextOperation.namespace);
            setNamespace(nextOperation.namespace);
        }
        setOperation(nextOperation);
        setOperationError(null);
        setInstallSuccess(null);
        setCompletedOperationId(null);
        refreshStatus();
    };

    const openInstall = () => {
        setReinstallMode(false);
        setInstallOpen(true);
    };
    const openReinstall = () => {
        setReinstallMode(true);
        setInstallOpen(true);
    };

    const context = snapshot?.cluster?.context || 'Current kube context';
    const lastRefresh = status.lastUpdated
        ? status.lastUpdated.toLocaleTimeString()
        : 'Not refreshed';
    const unhealthyStack = snapshot && ['absent', 'degraded', 'unreachable', 'unsupported'].includes(snapshot.status);
    const unhealthyDetails = snapshot?.components
        ?.filter((component) => ['degraded', 'missing'].includes(component.status))
        .map((component) => String(component.name || '').replace(/_/g, ' '))
        .filter(Boolean) || [];

    return (
        <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center pt-16 md:pl-24 w-full font-sans relative overflow-hidden bg-[radial-gradient(#334155_1.2px,transparent_1.2px)] bg-[size:24px_24px] bg-repeat">
            <div className="absolute top-0 -left-1/4 w-1/2 h-1/2 bg-cyan-600/20 rounded-full blur-3xl pointer-events-none animate-pulse" />
            <div className="absolute bottom-0 -right-1/4 w-1/2 h-1/2 bg-emerald-600/20 rounded-full blur-3xl pointer-events-none animate-pulse" style={{ animationDelay: '2s' }} />

            <WellLitHeader
                pageTitle="Observability"
                badgeLabel=""
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                extraActions={(
                    <Button variant="secondary" size="sm" onClick={refreshStatus} isLoading={status.loading}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        Refresh
                    </Button>
                )}
            />

            <main className="w-full max-w-none px-6 py-8 flex flex-col space-y-6 z-10 relative">
                <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 p-5 shadow-2xl backdrop-blur-xl group transition-all duration-500 hover:border-cyan-500/30">
                    <div className="absolute -top-24 -right-24 w-64 h-64 bg-cyan-500/10 rounded-full blur-3xl group-hover:bg-cyan-500/20 transition-all duration-700 pointer-events-none" />
                    <div className="relative flex flex-col gap-6">
                        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-start">
                            <div className="min-w-0">
                                <SectionLabel>Overview</SectionLabel>
                                <div className="flex items-start gap-4">
                                    <div className="hidden sm:flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-cyan-500/20 bg-cyan-500/10 shadow-[0_0_24px_rgba(34,211,238,0.08)]">
                                        <Webcam className="h-6 w-6 text-cyan-300" />
                                    </div>
                                    <div>
                                        <h1 className="text-xl font-bold tracking-tight text-white">Cluster observability control plane</h1>
                                    </div>
                                </div>
                                <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px]">
                                    <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-700/70 bg-slate-950/50 px-2.5 py-1.5 font-mono text-slate-300">
                                        <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                                        {context}
                                    </span>
                                    <Badge tone={status.stale ? 'warning' : 'success'} size="xs">
                                        {status.stale ? 'Stale snapshot' : 'Auto refresh · 5s'}
                                    </Badge>
                                    <span className="text-slate-500">Updated {lastRefresh}</span>
                                </div>
                            </div>
                            <div className="w-full sm:w-96 shrink-0 rounded-2xl border-2 border-dashed border-slate-800 bg-slate-950/40 p-5 transition-all hover:border-cyan-500/50">
                                <div className="flex items-center gap-2 text-cyan-400 font-semibold text-xs mb-3">
                                    <Upload size={16} />
                                    <span className="tracking-wide">Target cluster</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <Select
                                        id="observability-cluster"
                                        value={clusterId}
                                        onChange={(event) => setClusterId(event.target.value)}
                                        disabled={clusters.length === 0}
                                        className="flex-1"
                                    >
                                        {clusters.length === 0 && <option value="">No ready clusters</option>}
                                        {clusters.map((cluster) => (
                                            <option key={cluster.id} value={cluster.id}>
                                                {cluster.name || cluster.id}
                                            </option>
                                        ))}
                                    </Select>
                                </div>
                                {clustersError && (
                                    <p className="mt-2 flex items-center gap-1.5 text-[11px] text-red-300/90">
                                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                        {clustersError.message || 'Unable to load clusters'}
                                    </p>
                                )}
                            </div>
                        </div>

                    </div>
                </section>

                <section>
                    <div className="mb-3">
                        <SectionLabel tone="violet">Observability services</SectionLabel>
                    </div>
                    <div
                        className="mb-4 inline-flex flex-wrap items-center gap-1 rounded-2xl border border-slate-800/80 bg-slate-900/50 p-1.5 backdrop-blur-xl"
                        role="tablist"
                        aria-label="Observability service"
                    >
                        {SERVICE_TABS.map((tab) => {
                            const active = tab.value === activeServiceTab;
                            const Icon = tab.icon;
                            return (
                                <button
                                    key={tab.value}
                                    type="button"
                                    role="tab"
                                    aria-selected={active}
                                    onClick={() => setActiveServiceTab(tab.value)}
                                    className={cn(
                                        'inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-all duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/50',
                                        active
                                            ? 'bg-gradient-to-r from-cyan-500/20 to-emerald-500/15 text-white shadow-[0_0_18px_rgba(34,211,238,0.18)] ring-1 ring-cyan-400/30'
                                            : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-100'
                                    )}
                                >
                                    <Icon className={cn('h-4 w-4', active ? 'text-cyan-300' : 'text-slate-500')} />
                                    {tab.label}
                                </button>
                            );
                        })}
                    </div>
                </section>

                {activeServiceTab === 'cluster' && (
                    !clusterId ? (
                        <section className="relative overflow-hidden rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/80 via-slate-900/40 to-slate-950/90 p-5 shadow-xl backdrop-blur-xl">
                            <div className="relative">
                                <div className="mb-4">
                                    <SectionLabel tone="sky">Cluster infrastructure</SectionLabel>
                                </div>
                                <EmptyState
                                    icon={<Boxes className="h-10 w-10" />}
                                    title="No ready cluster selected"
                                    message="Cluster infrastructure observability requires a ready Kubernetes cluster. No status is shown until a ready cluster is available."
                                />
                            </div>
                        </section>
                    ) : (
                    <>
                <section className="relative overflow-hidden rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/80 via-slate-900/40 to-slate-950/90 p-5 shadow-xl backdrop-blur-xl">
                    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                        <div className="relative rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner">
                            <SectionLabel tone="sky">Observability UI</SectionLabel>
                            <p className="mt-1 text-xs text-slate-500">
                                Open the Prometheus and Grafana web UIs for this namespace through a forwarded tunnel.
                            </p>
                            <div className="mt-3 flex flex-wrap items-center gap-2">
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => openClusterLink('prometheus')}
                                    isLoading={openingLink === 'prometheus'}
                                    disabled={openingLink !== null}
                                >
                                    <Activity className="h-3.5 w-3.5 text-orange-300" /> Prometheus
                                </Button>
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => openClusterLink('grafana')}
                                    isLoading={openingLink === 'grafana'}
                                    disabled={openingLink !== null}
                                >
                                    <BarChart3 className="h-3.5 w-3.5 text-blue-300" /> Grafana
                                </Button>
                                {linksError && (
                                    <span className="flex items-center gap-1.5 text-[11px] text-red-300/90">
                                        <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                        {linksError}
                                    </span>
                                )}
                            </div>
                        </div>
                        <form onSubmit={applyNamespace} className="relative rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner">
                            <div className="absolute right-3 top-3 text-cyan-400/20">
                                <Sparkles className="h-5 w-5" />
                            </div>
                            <SectionLabel tone="sky">Observability target</SectionLabel>
                            <div className="flex-1">
                                <Label htmlFor="monitoring-namespace">Observability namespace</Label>
                                <Input
                                    id="monitoring-namespace"
                                    value={namespaceInput}
                                    onChange={(event) => setNamespaceInput(event.target.value)}
                                    placeholder={DEFAULT_NAMESPACE}
                                />
                            </div>
                            <div className="mt-3 flex items-center justify-between gap-3">
                                <span className="text-[10px] leading-relaxed text-slate-500">
                                    Uses the active kube context. No kubeconfig is accepted from the browser.
                                </span>
                                <Button type="submit" variant="secondary" size="sm">Inspect</Button>
                            </div>
                        </form>
                    </div>

                    {snapshot?.status === 'ready' && !operationId && (
                        <div className="mt-4 flex flex-col justify-between gap-4 rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner sm:flex-row sm:items-center">
                            <div>
                                <SectionLabel tone="sky">Stack lifecycle</SectionLabel>
                                <p className="mt-1 text-xs text-slate-500">
                                    Reinstalling removes the existing release and deletes the monitoring namespace, permanently deleting collected metrics.
                                </p>
                            </div>
                            <Button variant="outline" size="sm" onClick={openReinstall}>
                                <RefreshCw className="h-3.5 w-3.5 text-emerald-300" /> Reinstall stack
                            </Button>
                        </div>
                    )}
                </section>

                {status.error && (
                    <div
                        role="alert"
                        aria-live="assertive"
                        className="relative overflow-hidden rounded-xl border border-red-500/40 bg-gradient-to-r from-red-950/70 via-red-950/40 to-slate-950 p-4 shadow-[0_0_30px_rgba(239,68,68,0.08)]"
                    >
                        <div className="flex items-start justify-between gap-4">
                            <div className="flex items-start gap-3">
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-red-500/30 bg-red-500/15">
                                    <AlertOctagon className="h-5 w-5 text-red-300" />
                                </span>
                                <div>
                                    <div className="text-sm font-bold text-red-200">Observability service is not responding normally</div>
                                    <p className="mt-1 text-xs leading-relaxed text-red-200/75">
                                        {status.error.message}
                                        {snapshot && ' The last successful snapshot is shown below and may be stale.'}
                                    </p>
                                </div>
                            </div>
                            <Button variant="secondary" size="sm" onClick={refreshStatus} isLoading={status.loading}>
                                <RefreshCw className="h-3.5 w-3.5" /> Retry
                            </Button>
                        </div>
                    </div>
                )}

                {installSuccess && (
                    <div
                        role="status"
                        aria-live="polite"
                        className="relative overflow-hidden rounded-xl border border-emerald-500/35 bg-gradient-to-r from-emerald-950/70 via-emerald-950/30 to-slate-950 p-4 shadow-[0_0_30px_rgba(16,185,129,0.1)]"
                    >
                        <div className="flex items-start justify-between gap-4">
                            <div className="flex items-start gap-3">
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/15">
                                    <CheckCircle2 className="h-5 w-5 text-emerald-300" />
                                </span>
                                <div>
                                    <div className="text-sm font-bold text-emerald-200">
                                        Cluster observability stack installed successfully
                                    </div>
                                    <p className="mt-1 text-xs text-emerald-200/70">
                                        Prometheus and Grafana in <span className="font-mono">{installSuccess.namespace}</span> passed readiness verification.
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setInstallSuccess(null)}
                                className="rounded-lg p-1.5 text-emerald-300/60 transition-colors hover:bg-emerald-500/10 hover:text-emerald-200"
                                aria-label="Dismiss installation success message"
                            >
                                <X className="h-4 w-4" />
                            </button>
                        </div>
                    </div>
                )}

                {unhealthyStack && !status.error && (
                    <div
                        role="alert"
                        aria-live="polite"
                        className={`relative overflow-hidden rounded-xl border p-4 shadow-xl ${
                            snapshot.status === 'absent' || snapshot.status === 'unsupported'
                                ? 'border-amber-500/35 bg-gradient-to-r from-amber-950/60 via-amber-950/25 to-slate-950'
                                : 'border-red-500/40 bg-gradient-to-r from-red-950/70 via-red-950/35 to-slate-950'
                        }`}
                    >
                        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                            <div className="flex items-start gap-3">
                                <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border ${
                                    snapshot.status === 'absent' || snapshot.status === 'unsupported'
                                        ? 'border-amber-500/30 bg-amber-500/15'
                                        : 'border-red-500/30 bg-red-500/15'
                                }`}>
                                    <AlertTriangle className={`h-5 w-5 ${
                                        snapshot.status === 'absent' || snapshot.status === 'unsupported'
                                            ? 'text-amber-300'
                                            : 'text-red-300'
                                    }`} />
                                </span>
                                <div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <span className="text-sm font-bold text-white">Observability stack is not fully operational</span>
                                        <Badge
                                            tone={snapshot.status === 'absent' || snapshot.status === 'unsupported' ? 'warning' : 'danger'}
                                            size="xs"
                                        >
                                            {snapshot.status}
                                        </Badge>
                                    </div>
                                    <p className="mt-1 text-xs leading-relaxed text-slate-300">{snapshot.message}</p>
                                    {unhealthyDetails.length > 0 && (
                                        <p className="mt-1 text-[10px] text-slate-500">
                                            Affected components: {unhealthyDetails.join(', ')}
                                        </p>
                                    )}
                                </div>
                            </div>
                            {snapshot.status === 'absent' && !operationId ? (
                                <Button size="sm" onClick={openInstall}>
                                    Install stack
                                </Button>
                            ) : snapshot.status === 'degraded' && !operationId ? (
                                <Button size="sm" onClick={openReinstall}>
                                    Reinstall stack
                                </Button>
                            ) : (
                                <Button variant="secondary" size="sm" onClick={refreshStatus} isLoading={status.loading}>
                                    <RefreshCw className="h-3.5 w-3.5" /> Recheck
                                </Button>
                            )}
                        </div>
                    </div>
                )}

                {status.loading && !snapshot ? (
                    <LoadingState label="Discovering observability infrastructure…" />
                ) : snapshot ? (
                    <>
                        <ClusterStackSummary snapshot={snapshot} operation={operation} />
                        <ClusterStackOperationProgress
                            operation={operation}
                            error={operationError}
                            onRetryPreflight={snapshot.status === 'absent' ? openInstall : null}
                        />
                        <ClusterStackComponentTable components={snapshot.components} />

                        {snapshot.status === 'absent' && !operationId && (
                            <div className="relative overflow-hidden rounded-2xl border border-cyan-500/20 bg-gradient-to-br from-cyan-950/40 via-slate-900/80 to-slate-950 p-2 shadow-xl">
                                <EmptyState
                                    icon={<CloudCog className="h-10 w-10" />}
                                    title="Observability stack is not installed"
                                    message="Run mandatory preflight checks, review the installation plan, then install Prometheus and Grafana infrastructure."
                                    action={<Button onClick={openInstall}>Install observability stack</Button>}
                                />
                            </div>
                        )}

                        {snapshot.status === 'degraded' && (
                            <div className="relative overflow-hidden rounded-2xl border border-amber-500/20 bg-gradient-to-br from-amber-950/30 via-slate-900/80 to-slate-950 p-2 shadow-xl">
                                <EmptyState
                                    icon={<AlertTriangle className="h-10 w-10" />}
                                    title="Observability stack is degraded"
                                    message="Review component diagnostics, or reinstall the stack. Reinstalling removes the existing release and deletes stored metrics."
                                    action={<Button onClick={openReinstall}>Reinstall stack</Button>}
                                />
                            </div>
                        )}
                    </>
                ) : (
                    <div className="rounded-2xl border border-slate-800 bg-slate-900/70">
                        <EmptyState
                            title="Cluster status unavailable"
                            message="Check access to the current Kubernetes context and try again."
                            action={<Button variant="outline" onClick={refreshStatus}>Retry</Button>}
                        />
                    </div>
                )}
                    </>
                    )
                )}

                {activeServiceTab === 'accelerator' && (
                    <AcceleratorObservabilityPanel clusterId={clusterId} />
                )}

                {activeServiceTab === 'deployment' && (
                    profilingDeployment ? (
                        <DeploymentProfilingPanel
                            clusterId={clusterId}
                            deployment={profilingDeployment}
                            onBack={() => setProfilingDeployment(null)}
                        />
                    ) : (
                        <DeploymentObservabilityPanel
                            clusterId={clusterId}
                            onOpenProfiling={setProfilingDeployment}
                        />
                    )
                )}
            </main>

            <InstallClusterStackModal
                isOpen={installOpen}
                namespace={namespace}
                clusterId={clusterId}
                reinstall={reinstallMode}
                onClose={() => setInstallOpen(false)}
                onOperationStarted={startOperation}
            />
        </div>
    );
}
