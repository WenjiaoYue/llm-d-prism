// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, CircleHelp, XCircle } from 'lucide-react';
import { Badge, EmptyState, Panel, StatusChip } from '../ui';

const STATUS_ICONS = {
    ready: CheckCircle2,
    external: CheckCircle2,
    degraded: AlertTriangle,
    missing: XCircle,
};

const STATUS_COLORS = {
    ready: 'text-emerald-400',
    external: 'text-sky-400',
    progressing: 'text-cyan-400',
    degraded: 'text-amber-400',
    missing: 'text-red-400',
};

function label(value) {
    return String(value || 'unknown').replace(/_/g, ' ');
}

const KIND_LABELS = {
    workload: { label: 'Pod', tone: 'info' },
    configmap: { label: 'ConfigMap', tone: 'violet' },
    crd: { label: 'CRD', tone: 'warning' },
};

export function ClusterStackComponentTable({ components = [] }) {
    const [expanded, setExpanded] = useState({});

    return (
        <Panel
            title={<span className="text-[11px] font-extrabold uppercase tracking-widest text-sky-400/90">Stack components</span>}
            padding="none"
            className="overflow-hidden border-slate-800/80 bg-gradient-to-br from-slate-900 to-slate-950 shadow-xl"
        >
            {!components.length ? (
                <EmptyState title="No components discovered" message="Component details will appear after a successful status query." />
            ) : (
                <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse text-sm">
                        <thead className="border-y border-slate-800/70 bg-slate-950/70 text-slate-500 text-[10px] uppercase tracking-wider">
                            <tr>
                                <th className="px-4 py-3 font-semibold">Component</th>
                                <th className="px-4 py-3 font-semibold">Type</th>
                                <th className="px-4 py-3 font-semibold">Status</th>
                                <th className="px-4 py-3 font-semibold">Ready / desired</th>
                                <th className="px-4 py-3 font-semibold">Source</th>
                                <th className="px-4 py-3 font-semibold">Diagnostics</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/60">
                            {components.map((component) => {
                                const diagnostics = component.diagnostics || [];
                                const canExpand = diagnostics.length > 0;
                                const isExpanded = Boolean(expanded[component.name]);
                                const StatusIcon = STATUS_ICONS[component.status] || CircleHelp;
                                return (
                                    <React.Fragment key={component.name}>
                                        <tr className="transition-colors hover:bg-slate-800/20">
                                            <td className="px-4 py-3 font-medium text-slate-200">
                                                <span className="inline-flex items-center gap-2">
                                                    <StatusIcon className={`h-4 w-4 ${STATUS_COLORS[component.status] || 'text-slate-500'}`} aria-hidden="true" />
                                                    {label(component.name)}
                                                </span>
                                            </td>
                                            <td className="px-4 py-3">
                                                <Badge tone={(KIND_LABELS[component.kind] || { tone: 'neutral' }).tone}>
                                                    {(KIND_LABELS[component.kind] || { label: label(component.kind) }).label}
                                                </Badge>
                                            </td>
                                            <td className="px-4 py-3">
                                                <StatusChip status={component.status} label={label(component.status)} pulse={component.status === 'progressing'} />
                                            </td>
                                            <td className="px-4 py-3">
                                                <div className="flex min-w-28 items-center gap-2">
                                                    <span className="w-10 font-mono text-xs text-slate-400">{component.ready ?? '—'} / {component.desired ?? '—'}</span>
                                                    {component.desired > 0 && (
                                                        <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                                                            <span
                                                                className="block h-full rounded-full bg-gradient-to-r from-cyan-500 to-emerald-400"
                                                                style={{ width: `${Math.min(100, ((component.ready || 0) / component.desired) * 100)}%` }}
                                                            />
                                                        </span>
                                                    )}
                                                </div>
                                            </td>
                                            <td className="px-4 py-3"><Badge tone="neutral">{label(component.source)}</Badge></td>
                                            <td className="px-4 py-3">
                                                {canExpand ? (
                                                    <button
                                                        type="button"
                                                        onClick={() => setExpanded((current) => ({ ...current, [component.name]: !isExpanded }))}
                                                        className="inline-flex items-center gap-1 text-xs font-medium text-theme-muted hover:text-theme-text"
                                                        aria-expanded={isExpanded}
                                                    >
                                                        {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                                                        {diagnostics.length} item{diagnostics.length === 1 ? '' : 's'}
                                                    </button>
                                                ) : <span className="text-xs text-slate-600">Healthy</span>}
                                            </td>
                                        </tr>
                                        {isExpanded && (
                                            <tr>
                                                <td colSpan={6} className="px-4 pb-4">
                                                    <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3 space-y-2">
                                                        {diagnostics.map((diagnostic, index) => (
                                                            <div key={`${diagnostic.code || 'diagnostic'}-${index}`} className="text-xs text-theme-muted">
                                                                <span className="font-semibold text-theme-text">{diagnostic.code || label(diagnostic.severity)}:</span>{' '}
                                                                {diagnostic.message}
                                                                {diagnostic.resource && <span className="font-mono"> ({diagnostic.resource})</span>}
                                                            </div>
                                                        ))}
                                                    </div>
                                                </td>
                                            </tr>
                                        )}
                                    </React.Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            )}
        </Panel>
    );
}
