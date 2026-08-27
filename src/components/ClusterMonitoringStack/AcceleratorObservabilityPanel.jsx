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
    AlertOctagon,
    AlertTriangle,
    BarChart3,
    CheckCircle2,
    Gauge,
    RefreshCw,
    X,
} from 'lucide-react';
import { Badge, Button, EmptyState, LoadingState, SectionLabel, ToggleGroup } from '../ui';
import { ClusterStackComponentTable } from './ClusterStackComponentTable';
import { ClusterStackOperationProgress } from './ClusterStackOperationProgress';
import { InstallAcceleratorModal } from './InstallAcceleratorModal';
import {
    getAcceleratorCapabilities,
    getAcceleratorLinks,
    getAcceleratorOperation,
} from './acceleratorObservabilityBackend';
import { useAcceleratorObservability } from './useAcceleratorObservability';

const ACTIVE_OPERATION_STATUSES = new Set(['queued', 'running']);

const STATUS_META = {
    ready: { tone: 'success', label: 'Active' },
    installing: { tone: 'info', label: 'Installing' },
    absent: { tone: 'warning', label: 'Not installed' },
    degraded: { tone: 'danger', label: 'Degraded' },
    unreachable: { tone: 'danger', label: 'Unreachable' },
    unsupported: { tone: 'danger', label: 'Unsupported' },
    unknown: { tone: 'neutral', label: 'Unknown' },
};

function display(value) {
    return String(value || 'unknown').replace(/_/g, ' ');
}

export function AcceleratorObservabilityPanel({ clusterId }) {
    const [capabilities, setCapabilities] = useState([]);
    const [capabilitiesError, setCapabilitiesError] = useState(null);
    const [activeType, setActiveType] = useState('intel_gpu');
    const [namespace, setNamespace] = useState('intel-xpumd');
    const [accessMode, setAccessMode] = useState(null);
    const [installOpen, setInstallOpen] = useState(false);
    const [operation, setOperation] = useState(null);
    const [operationError, setOperationError] = useState(null);
    const [installSuccess, setInstallSuccess] = useState(null);
    const [completedOperationId, setCompletedOperationId] = useState(null);
    const [linksError, setLinksError] = useState(null);
    const [openingLink, setOpeningLink] = useState(null);

    const status = useAcceleratorObservability(activeType, namespace, accessMode, clusterId);
    const snapshot = status.data;
    const refreshStatus = status.refresh;
    const snapshotOperationId = snapshot?.active_operation_id;
    const operationId = operation?.operation_id
        || (snapshotOperationId !== completedOperationId ? snapshotOperationId : null);

    useEffect(() => {
        let cancelled = false;
        getAcceleratorCapabilities()
            .then((payload) => {
                if (cancelled) return;
                const accelerators = payload?.accelerators || [];
                setCapabilities(accelerators);
                if (accelerators.length && !accelerators.some((entry) => entry.type === 'intel_gpu')) {
                    setActiveType(accelerators[0].type);
                    setNamespace((current) => accelerators[0].default_namespace || current);
                } else if (accelerators.length) {
                    const intel = accelerators.find((entry) => entry.type === 'intel_gpu');
                    setNamespace((current) => intel?.default_namespace || current);
                }
            })
            .catch((error) => {
                if (!cancelled) setCapabilitiesError(error);
            });
        return () => { cancelled = true; };
    }, []);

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
                const nextOperation = await getAcceleratorOperation(activeType, operationId, { signal: controller.signal });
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
    }, [activeType, completedOperationId, namespace, operationId, operation?.status, refreshStatus]);

    useEffect(() => {
        if (!installSuccess) return undefined;
        const timer = window.setTimeout(() => setInstallSuccess(null), 10000);
        return () => window.clearTimeout(timer);
    }, [installSuccess]);

    const selectAccelerator = (type) => {
        const capability = capabilities.find((entry) => entry.type === type);
        setActiveType(type);
        setNamespace(capability?.default_namespace || 'intel-xpumd');
        setAccessMode(null);
        setOperation(null);
        setOperationError(null);
        setInstallSuccess(null);
        setCompletedOperationId(null);
    };

    const startOperation = (nextOperation) => {
        if (nextOperation.namespace && nextOperation.namespace !== namespace) {
            setNamespace(nextOperation.namespace);
        }
        setOperation(nextOperation);
        setOperationError(null);
        setInstallSuccess(null);
        setCompletedOperationId(null);
        refreshStatus();
    };

    const openLink = async (kind) => {
        setOpeningLink(kind);
        setLinksError(null);
        try {
            const payload = await getAcceleratorLinks(activeType, { clusterId });
            const link = (payload?.links || []).find((entry) => entry.kind === kind);
            if (!link?.available || !link.local_port) {
                setLinksError(link?.message || `${kind} dashboard is not available`);
                return;
            }
            // The tunnel binds to 0.0.0.0 on the API host; reuse the same host the
            // browser already used so external machines can reach it.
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

    const accessModes = (snapshot?.access_modes || []).map((entry) => ({
        value: entry.mode,
        label: display(entry.mode),
        disabled: !entry.available,
    }));
    const effectiveAccessMode = accessMode || snapshot?.access_mode || 'dra';
    const unavailableMessages = (snapshot?.access_modes || [])
        .filter((entry) => entry.mode === effectiveAccessMode && !entry.available && entry.message)
        .map((entry) => entry.message);
    const statusMeta = STATUS_META[snapshot?.status] || STATUS_META.unknown;
    const canInstall = !operationId && ['absent', 'degraded', 'ready'].includes(snapshot?.status);

    const tabOptions = capabilities.map((entry) => ({
        value: entry.type,
        label: entry.display_name,
    }));

    if (!clusterId) {
        return (
            <section className="relative overflow-hidden rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/80 via-slate-900/40 to-slate-950/90 p-5 shadow-xl backdrop-blur-xl">
                <div className="relative">
                    <div className="mb-4">
                        <SectionLabel tone="emerald">Accelerator Observability services</SectionLabel>
                    </div>
                    <EmptyState
                        icon={<Gauge className="h-10 w-10" />}
                        title="No ready cluster selected"
                        message="Accelerator observability requires a ready Kubernetes cluster. No status is shown until a ready cluster is available."
                    />
                </div>
            </section>
        );
    }

    return (
        <section className="relative overflow-hidden rounded-2xl border border-emerald-500/20 bg-gradient-to-br from-slate-900/80 via-slate-900/40 to-slate-950/90 p-5 shadow-2xl backdrop-blur-xl">
            <div className="absolute -top-24 -right-24 w-64 h-64 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none" />

            <div className="relative">
                <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
                    <div>
                        <SectionLabel tone="emerald">Accelerator Observability services</SectionLabel>
                    </div>
                    <span className="hidden text-[10px] font-mono uppercase tracking-wider text-slate-600 sm:block">
                        {activeType ? '1' : '0'} of {capabilities.length || 1} available
                    </span>
                </div>

                {capabilities.length > 1 && (
                    <div className="mb-4" role="tablist" aria-label="Accelerator type">
                        <ToggleGroup options={tabOptions} value={activeType} onChange={selectAccelerator} />
                    </div>
                )}

                {capabilitiesError && (
                    <div className="rounded-xl border border-red-500/40 bg-red-950/60 p-4 text-xs text-red-200">
                        {capabilitiesError.message || 'Unable to load accelerator capabilities'}
                    </div>
                )}

                {status.loading && !snapshot ? (
                    <LoadingState label="Discovering accelerator observability…" />
                ) : status.error ? (
                    <div className="rounded-xl border border-red-500/40 bg-red-950/60 p-4">
                        <div className="flex items-start justify-between gap-4">
                            <div className="flex items-start gap-3">
                                <AlertOctagon className="mt-0.5 h-5 w-5 shrink-0 text-red-300" />
                                <div>
                                    <div className="text-sm font-bold text-red-200">Accelerator observability service is not responding normally</div>
                                    <p className="mt-1 text-xs text-red-200/75">{status.error.message}</p>
                                </div>
                            </div>
                            <Button variant="secondary" size="sm" onClick={refreshStatus} isLoading={status.loading}>
                                <RefreshCw className="h-3.5 w-3.5" /> Retry
                            </Button>
                        </div>
                    </div>
                ) : snapshot ? (
                    <>
                        <div className="rounded-xl border border-slate-800/80 bg-slate-950/55 p-4">
                            <div className="flex flex-wrap items-start justify-between gap-4">
                                <div className="flex items-start gap-3">
                                    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-500/10">
                                        <Gauge className="h-5 w-5 text-emerald-300" />
                                    </span>
                                    <div>
                                        <div className="flex flex-wrap items-center gap-2">
                                            <h3 className="text-sm font-bold text-white">Intel GPU</h3>
                                            <Badge tone={statusMeta.tone} size="xs">{statusMeta.label}</Badge>
                                        </div>
                                        <p className="mt-1 text-xs leading-relaxed text-slate-400">
                                            {snapshot.message || 'Intel GPU telemetry collected through the xpumd DaemonSet.'}
                                        </p>
                                    </div>
                                </div>
                            </div>

                            <div className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-2">
                                <div className="relative rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner">
                                    <SectionLabel tone="emerald">Observability UI</SectionLabel>
                                    <p className="mt-1 text-xs text-slate-500">
                                        Open the Prometheus and Grafana web UIs for this accelerator through a forwarded tunnel.
                                    </p>
                                    {snapshot.cluster_reachable !== false && (
                                        <div className="mt-3 flex flex-wrap items-center gap-2">
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => openLink('prometheus')}
                                                isLoading={openingLink === 'prometheus'}
                                                disabled={openingLink !== null}
                                            >
                                                <Activity className="h-3.5 w-3.5 text-orange-300" /> Prometheus
                                            </Button>
                                            <Button
                                                variant="outline"
                                                size="sm"
                                                onClick={() => openLink('grafana')}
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
                                    )}
                                </div>

                                <div className="relative rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner">
                                    <SectionLabel tone="emerald">GPU access mode</SectionLabel>
                                    <p className="mt-1 text-xs text-slate-500">
                                        Detected from the environment. Choose the access mode used to expose Intel GPU metrics.
                                    </p>
                                    <div className="mt-3">
                                        <ToggleGroup
                                            options={accessModes}
                                            value={effectiveAccessMode}
                                            onChange={(mode) => setAccessMode(mode)}
                                            fullWidth
                                        />
                                        {unavailableMessages.length > 0 && (
                                            <div className="mt-2 space-y-1.5">
                                                {unavailableMessages.map((message, index) => (
                                                    <div key={`${message}-${index}`} className="flex items-start gap-2 text-[11px] text-amber-300/90">
                                                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                                        <span>{message}</span>
                                                    </div>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        </div>

                        {snapshot?.status === 'ready' && !operationId && (
                            <div className="mt-4 flex flex-col justify-between gap-4 rounded-xl border border-slate-800/80 bg-slate-950/55 p-4 shadow-inner sm:flex-row sm:items-center">
                                <div>
                                    <SectionLabel tone="emerald">Accelerator lifecycle</SectionLabel>
                                    <p className="mt-1 text-xs text-slate-500">
                                        Reinstalling removes the existing xpumd release and deletes its namespace, permanently deleting collected metrics.
                                    </p>
                                </div>
                                <Button variant="outline" size="sm" onClick={() => setInstallOpen(true)}>
                                    <RefreshCw className="h-3.5 w-3.5 text-emerald-300" /> Reinstall
                                </Button>
                            </div>
                        )}

                        {installSuccess && (
                            <div className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-emerald-500/35 bg-emerald-950/50 p-4">
                                <div className="flex items-start gap-3">
                                    <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-300" />
                                    <div>
                                        <div className="text-sm font-bold text-emerald-200">Intel GPU observability installed successfully</div>
                                        <p className="mt-1 text-xs text-emerald-200/70">
                                            xpumd in <span className="font-mono">{installSuccess.namespace}</span> passed readiness verification.
                                        </p>
                                    </div>
                                </div>
                                <button type="button" onClick={() => setInstallSuccess(null)} className="rounded-lg p-1.5 text-emerald-300/60 hover:bg-emerald-500/10" aria-label="Dismiss">
                                    <X className="h-4 w-4" />
                                </button>
                            </div>
                        )}

                        <div className="mt-4">
                            <ClusterStackOperationProgress
                                operation={operation}
                                error={operationError}
                                onRetryPreflight={canInstall ? () => setInstallOpen(true) : null}
                            />
                        </div>

                        <div className="mt-4">
                            <ClusterStackComponentTable components={snapshot.components} />
                        </div>

                        {snapshot.status === 'absent' && !operationId && (
                            <div className="mt-4 rounded-xl border border-emerald-500/20 bg-emerald-950/30 p-2">
                                <EmptyState
                                    icon={<Gauge className="h-10 w-10" />}
                                    title="Intel GPU observability is not installed"
                                    message="Run preflight checks, pick a detected GPU access mode, then install the xpumd chart. Prometheus and Grafana reuse the existing Cluster infrastructure stack."
                                    action={<Button onClick={() => setInstallOpen(true)}>Install accelerator observability</Button>}
                                />
                            </div>
                        )}

                        {snapshot.status === 'degraded' && (
                            <div className="mt-4 rounded-xl border border-amber-500/20 bg-amber-950/30 p-2">
                                <EmptyState
                                    icon={<AlertTriangle className="h-10 w-10" />}
                                    title="Intel GPU observability is incomplete"
                                    message="Some xpumd resources are missing. Run preflight and reinstall to reconcile the chart; Prometheus and Grafana reuse the existing Cluster infrastructure stack."
                                    action={(
                                        <div className="flex items-center justify-center gap-2">
                                            <Button onClick={() => setInstallOpen(true)}>Repair / reinstall</Button>
                                            <Button variant="outline" onClick={refreshStatus}>Refresh status</Button>
                                        </div>
                                    )}
                                />
                            </div>
                        )}
                    </>
                ) : (
                    <EmptyState
                        title="Accelerator status unavailable"
                        message="Check access to the current Kubernetes context and try again."
                        action={<Button variant="outline" onClick={refreshStatus}>Retry</Button>}
                    />
                )}
            </div>

            <InstallAcceleratorModal
                isOpen={installOpen}
                accelerator={activeType}
                defaultNamespace={namespace}
                status={snapshot}
                initialAccessMode={accessMode}
                clusterId={clusterId}
                onClose={() => setInstallOpen(false)}
                onOperationStarted={startOperation}
            />
        </section>
    );
}
