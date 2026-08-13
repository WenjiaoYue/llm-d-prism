// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import React from 'react';
import { Activity, Boxes, PackageCheck, Workflow } from 'lucide-react';
import { StatusChip } from '../ui';

function display(value) {
    return String(value || 'unknown').replace(/_/g, ' ');
}

export function ClusterStackSummary({ snapshot, operation }) {
    const components = snapshot?.components || [];
    const readyCount = components.filter((component) =>
        ['ready', 'external'].includes(component.status)
    ).length;
    const release = snapshot?.release;
    const activeOperation = operation || (snapshot?.active_operation_id
        ? { operation_id: snapshot.active_operation_id, status: 'running' }
        : null);

    const cards = [
        {
            label: 'Stack status',
            icon: Activity,
            accent: 'text-cyan-300 bg-cyan-500/10 border-cyan-500/20',
            value: <StatusChip status={snapshot?.status} label={display(snapshot?.status)} pulse={snapshot?.status === 'installing'} />,
            detail: snapshot?.message || 'No status message',
        },
        {
            label: 'Ready components',
            icon: Boxes,
            accent: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20',
            value: <span className="font-mono">{readyCount}<span className="text-slate-500"> / {components.length}</span></span>,
            detail: 'Required and discovered services',
        },
        {
            label: 'Helm release',
            icon: PackageCheck,
            accent: 'text-sky-300 bg-sky-500/10 border-sky-500/20',
            value: <span className="font-mono">{release?.name || '—'}</span>,
            detail: `${display(release?.status)} · revision ${release?.revision ?? '—'}`,
        },
        {
            label: 'Active operation',
            icon: Workflow,
            accent: 'text-violet-300 bg-violet-500/10 border-violet-500/20',
            value: activeOperation ? display(activeOperation.status) : 'None',
            detail: activeOperation?.operation_id ? activeOperation.operation_id.slice(0, 12) : 'No mutation in progress',
        },
    ];

    return (
        <section>
            <div className="mb-3 text-[10px] font-extrabold uppercase tracking-widest text-emerald-400/90">Live infrastructure state</div>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {cards.map(({ label, icon, accent, value, detail }) => (
                    <div key={label} className="group relative overflow-hidden rounded-xl border border-slate-800/80 bg-gradient-to-br from-slate-900 to-slate-950 p-4 shadow-lg transition-all hover:-translate-y-0.5 hover:border-slate-700">
                        <div className="flex items-center justify-between">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">{label}</span>
                            <span className={`flex h-8 w-8 items-center justify-center rounded-lg border ${accent}`}>
                                {React.createElement(icon, { className: 'h-4 w-4' })}
                            </span>
                        </div>
                        <div className="mt-3 min-h-7 text-lg font-bold text-white">{value}</div>
                        <div className="mt-2 truncate text-[10px] text-slate-500" title={detail}>{detail}</div>
                    </div>
                ))}
            </div>
        </section>
    );
}
