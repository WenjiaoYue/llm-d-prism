// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import React, { useEffect, useState } from 'react';
import {
    AlertTriangle,
    AlertOctagon,
    Boxes,
    CheckCircle2,
    ChevronRight,
    CloudCog,
    RefreshCw,
    ServerCog,
    ShieldCheck,
    Sparkles,
    Webcam,
    X,
} from 'lucide-react';
import { Badge, Button, EmptyState, Input, Label, LoadingState, SectionLabel, WellLitHeader } from '../ui';
import { ClusterStackComponentTable } from './ClusterStackComponentTable';
import { ClusterStackOperationProgress } from './ClusterStackOperationProgress';
import { ClusterStackSummary } from './ClusterStackSummary';
import { InstallClusterStackModal } from './InstallClusterStackModal';
import { getClusterStackOperation } from './clusterMonitoringStackBackend';
import { useClusterMonitoringStackStatus } from './useClusterMonitoringStackStatus';

const DEFAULT_NAMESPACE = 'llm-d-monitoring';
const ACTIVE_OPERATION_STATUSES = new Set(['queued', 'running']);

export default function ClusterMonitoringStackDashboard({ onNavigateBack, onToggleMobileNav }) {
    const [namespaceInput, setNamespaceInput] = useState(DEFAULT_NAMESPACE);
    const [namespace, setNamespace] = useState(DEFAULT_NAMESPACE);
    const [installOpen, setInstallOpen] = useState(false);
    const [operation, setOperation] = useState(null);
    const [operationError, setOperationError] = useState(null);
    const [installSuccess, setInstallSuccess] = useState(null);
    const [completedOperationId, setCompletedOperationId] = useState(null);
    const status = useClusterMonitoringStackStatus(namespace);
    const refreshStatus = status.refresh;
    const snapshot = status.data;
    const snapshotOperationId = snapshot?.active_operation_id;
    const operationId = operation?.operation_id
        || (snapshotOperationId !== completedOperationId ? snapshotOperationId : null);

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
                badgeLabel="Cluster operator"
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                extraActions={(
                    <Button variant="secondary" size="sm" onClick={refreshStatus} isLoading={status.loading}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        Refresh
                    </Button>
                )}
            />

            <main className="w-full max-w-7xl px-6 py-8 flex flex-col space-y-6 z-10 relative">
                <section className="relative overflow-hidden border border-slate-800/80 rounded-2xl bg-gradient-to-br from-slate-900/90 via-slate-900/50 to-slate-950/90 p-5 shadow-2xl backdrop-blur-xl group transition-all duration-500 hover:border-cyan-500/30">
                    <div className="absolute -top-24 -right-24 w-64 h-64 bg-cyan-500/10 rounded-full blur-3xl group-hover:bg-cyan-500/20 transition-all duration-700 pointer-events-none" />
                    <div className="relative grid grid-cols-1 gap-6 lg:grid-cols-[1.25fr_1fr]">
                        <div className="flex flex-col justify-between gap-5">
                            <div>
                                <SectionLabel>Overview</SectionLabel>
                                <div className="flex items-start gap-4">
                                    <div className="hidden sm:flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-cyan-500/20 bg-cyan-500/10 shadow-[0_0_24px_rgba(34,211,238,0.08)]">
                                        <Webcam className="h-6 w-6 text-cyan-300" />
                                    </div>
                                    <div>
                                        <h1 className="text-xl font-bold tracking-tight text-white">Cluster observability control plane</h1>
                                        <p className="mt-2 max-w-2xl text-xs leading-relaxed text-slate-300">
                                            Continuously verifies the cluster-level Prometheus and Grafana stack, its operators, CRDs, and llm-d dashboards. Missing infrastructure can be installed through a guarded preflight workflow. Per-deployment llm-d instance monitoring is planned separately.
                                        </p>
                                    </div>
                                </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 text-[10px]">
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
                </section>

                <section>
                    <div className="mb-3 flex items-end justify-between gap-4">
                        <div>
                            <SectionLabel tone="violet">Observability services</SectionLabel>
                            <p className="text-xs text-slate-500">
                                Cluster-wide observability stack, managed separately from per-deployment llm-d instance monitoring.
                            </p>
                        </div>
                        <span className="hidden text-[10px] font-mono uppercase tracking-wider text-slate-600 sm:block">
                            1 of 2 available
                        </span>
                    </div>
                    <div className="grid gap-3 lg:grid-cols-2">
                        <div className="relative overflow-hidden rounded-xl border border-cyan-500/35 bg-gradient-to-br from-cyan-950/35 via-slate-900 to-slate-950 p-4 shadow-[0_0_30px_rgba(6,182,212,0.06)]">
                            <div className="absolute inset-y-0 left-0 w-1 bg-gradient-to-b from-cyan-400 to-emerald-400" />
                            <div className="flex items-start justify-between gap-4">
                                <div className="flex items-start gap-3">
                                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-cyan-500/25 bg-cyan-500/10">
                                        <ServerCog className="h-4.5 w-4.5 text-cyan-300" />
                                    </span>
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <h2 className="text-sm font-semibold text-white">Cluster infrastructure</h2>
                                            <Badge tone="success" size="xs">Active</Badge>
                                        </div>
                                        <p className="mt-1 text-[11px] leading-relaxed text-slate-400">
                                            Prometheus, Grafana, Operator, CRDs, exporters, and shared dashboards.
                                        </p>
                                    </div>
                                </div>
                                <ChevronRight className="mt-2 h-4 w-4 text-cyan-400" />
                            </div>
                        </div>

                        <div
                            aria-disabled="true"
                            className="relative overflow-hidden rounded-xl border border-dashed border-slate-700/80 bg-slate-900/35 p-4 opacity-75"
                        >
                            <div className="flex items-start justify-between gap-4">
                                <div className="flex items-start gap-3">
                                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-violet-500/20 bg-violet-500/10">
                                        <Boxes className="h-4.5 w-4.5 text-violet-300" />
                                    </span>
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <h2 className="text-sm font-semibold text-slate-300">Deployment monitoring</h2>
                                            <Badge tone="violet" size="xs">Planned</Badge>
                                        </div>
                                        <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                                            Per-namespace llm-d guide instances, monitor resources, scrape targets, and role metrics.
                                        </p>
                                    </div>
                                </div>
                                <span className="mt-1 rounded border border-slate-700 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-slate-500">
                                    Reserved
                                </span>
                            </div>
                        </div>
                    </div>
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
                                <Button size="sm" onClick={() => setInstallOpen(true)}>
                                    Install stack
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
                            onRetryPreflight={snapshot.status === 'absent' ? () => setInstallOpen(true) : null}
                        />
                        <ClusterStackComponentTable components={snapshot.components} />

                        {snapshot.status === 'absent' && !operationId && (
                            <div className="relative overflow-hidden rounded-2xl border border-cyan-500/20 bg-gradient-to-br from-cyan-950/40 via-slate-900/80 to-slate-950 p-2 shadow-xl">
                                <EmptyState
                                    icon={<CloudCog className="h-10 w-10" />}
                                    title="Observability stack is not installed"
                                    message="Run mandatory preflight checks, review the installation plan, then install Prometheus and Grafana infrastructure."
                                    action={<Button onClick={() => setInstallOpen(true)}>Install observability stack</Button>}
                                />
                            </div>
                        )}

                        {snapshot.status === 'degraded' && (
                            <div className="relative overflow-hidden rounded-2xl border border-amber-500/20 bg-gradient-to-br from-amber-950/30 via-slate-900/80 to-slate-950 p-2 shadow-xl">
                                <EmptyState
                                    icon={<AlertTriangle className="h-10 w-10" />}
                                    title="Observability stack is degraded"
                                    message="Review component diagnostics and refresh after resolving the underlying resources. Reinstallation is not available for an existing release."
                                    action={<Button variant="outline" onClick={refreshStatus}>Refresh status</Button>}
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
            </main>

            <InstallClusterStackModal
                isOpen={installOpen}
                namespace={namespace}
                onClose={() => setInstallOpen(false)}
                onOperationStarted={startOperation}
            />
        </div>
    );
}
