// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    Activity, AlertTriangle, ArrowLeft, Brain, GitBranch, Maximize2,
    Repeat, RotateCcw, Send, Users, Zap, ZoomIn, ZoomOut,
} from 'lucide-react';
import * as echarts from 'echarts/core';
import { SankeyChart } from 'echarts/charts';
import { TooltipComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import { Badge, Button, EmptyState, LoadingState, SectionLabel } from '../ui';
import { getDeploymentFlowMap } from './clusterMonitoringStackBackend';

echarts.use([SankeyChart, TooltipComponent, CanvasRenderer]);

const PROFILING_TABS = [
    { value: 'flow-map', label: 'Flow Map', icon: GitBranch },
];

// Real-time refresh floor: re-schedule the next fetch this many milliseconds
// after each response returns (self-rescheduling, so a slow backend never
// piles up overlapping requests).
const FLOW_REFRESH_MS = 800;

function formatRate(value, suffix) {
    if (value == null || !Number.isFinite(value)) return '—';
    if (value >= 1000) return `${(value / 1000).toFixed(1)}K ${suffix}`;
    if (value >= 100) return `${value.toFixed(0)} ${suffix}`;
    if (value >= 1) return `${value.toFixed(1)} ${suffix}`;
    return `${value.toFixed(2)} ${suffix}`;
}

function formatQueue(value) {
    if (value == null || !Number.isFinite(value)) return '—';
    if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
    return value.toFixed(0);
}

function formatPercent(value) {
    if (value == null || !Number.isFinite(value)) return '—';
    return `${value.toFixed(0)}%`;
}

const ROLE_COLOR = {
    users: '#94a3b8',
    epp: '#22d3ee',
    prefill: '#a78bfa',
    decode: '#34d399',
    output: '#f472b6',
};

const ROLE_SHORT = {
    epp: 'EPP', prefill: 'Prefill', decode: 'Decode', output: 'Output',
};

// Monochrome (white) role glyph rendered inside each node card.
const ROLE_ICON = {
    users: Users,
    epp: Zap,
    prefill: Brain,
    decode: Repeat,
    output: Send,
};

function roleIconFor(node) {
    if (!node) return null;
    if (node.isUser) return ROLE_ICON.users;
    return ROLE_ICON[node.role] || null;
}

const LINK_COLOR = {
    success: '#b0c46b',
    error: '#e07a7a',
    idle: '#64748b',
};

// Solid dark backdrop for the flow-map canvas. Each ribbon is outlined with
// this same colour so adjacent links show a small, clean gap between them
// (echarts sankey has no native link-gap option, so a background-coloured
// stroke is the reliable way to separate neighbouring ribbons).
const FLOW_GAP_COLOR = '#0b1120';

function FlowToolButton({ children, active, label, onClick }) {
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            onClick={onClick}
            className={`flex h-8 w-8 items-center justify-center rounded-full border transition-colors ${
                active
                    ? 'border-lime-300/40 bg-lime-400 text-slate-950'
                    : 'border-slate-700/60 bg-slate-900/60 text-slate-400 hover:text-slate-200'
            }`}
        >
            {children}
        </button>
    );
}

function shortInstanceName(name) {
    if (!name) return '';
    const parts = String(name).split('-');
    return parts.length > 2 ? parts.slice(-2).join('-') : String(name);
}

const FLOW_MAP_WIDTH = 1400;
const FLOW_MAP_HEIGHT = 680;

function nodeLabelRich() {
    return {
        role: { color: '#e2e8f0', fontSize: 11, fontWeight: 700, lineHeight: 16 },
        name: { color: '#f8fafc', fontSize: 9, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 14 },
        queue: { color: '#f8fafc', fontSize: 9, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 14 },
        cache: { color: '#fbbf24', fontSize: 9, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', lineHeight: 14 },
    };
}

function nodeLabelFormatter(params) {
    const node = params.data || {};
    const isUser = node.isUser;
    const roleLabel = isUser ? 'USERS' : ((ROLE_SHORT[node.role] || node.role || '').toUpperCase());
    const showCache = !isUser && node.role !== 'output';
    const m = node.metrics || {};
    const queue = m.queue_length;
    const hasQueue = showCache && queue != null && Number.isFinite(queue);
    const kv = m.kv_cache_usage_perc;
    const prefixHit = m.prefix_cache_hit_rate;
    const extHit = m.external_prefix_cache_hit_rate;
    const lines = [`{role|${roleLabel}}`];
    if (node.shortLabel) lines.push(`{name|${node.shortLabel}}`);
    if (hasQueue) lines.push(`{queue|queue ${formatQueue(queue)}}`);
    if (showCache && kv != null && Number.isFinite(kv)) lines.push(`{cache|KV cache ${formatPercent(kv)}}`);
    if (showCache && prefixHit != null && Number.isFinite(prefixHit)) lines.push(`{cache|prefix hit ${formatPercent(prefixHit)}}`);
    if (showCache && extHit != null && Number.isFinite(extHit)) lines.push(`{cache|ext hit ${formatPercent(extHit)}}`);
    return lines.join('\n');
}

// Builds an ECharts sankey option from live flow-map data. Nodes are pure-text
// rounded rectangles with their role / instance / queue rendered beside the
// card (like a normal Sankey). Links are curved ribbons whose thickness is
// proportional to throughput: every adjacent stage pair carries two ribbons —
// an "ok" ribbon for requests that advance and a "fail" ribbon for the ones
// that fail at that hop — so failures stay visible at the stage where they
// occurred instead of pooling into a single Failed sink.
function buildSankeyOption(present, metric, simulation) {
    const showErrors = metric === 'request';

    // One column per stage: users, each present role's instances, then the
    // output sink column.
    const columns = [[{
        id: 'users',
        role: 'users',
        label: 'Users',
        isUser: true,
        metrics: null,
        shortLabel: '',
    }]];
    for (const component of present) {
        const instances = component.instances || [];
        const nodeFor = (instance, index) => {
            const name = typeof instance === 'string' ? instance : (instance && instance.name);
            return {
                id: `${component.role}:${name || index}`,
                role: component.role,
                label: name || component.label,
                shortLabel: shortInstanceName(name),
                isUser: false,
                metrics: (typeof instance === 'object' && instance) ? instance : component,
            };
        };
        // Fall back to a single aggregate node if no per-instance breakdown exists.
        columns.push(instances.length
            ? instances.map(nodeFor)
            : [nodeFor({ name: component.label, ...component }, 0)]);
    }
    const sinkCol = [{
        id: 'output',
        role: 'output',
        label: 'Output',
        isUser: false,
        metrics: null,
        shortLabel: '',
    }];
    columns.push(sinkCol);

    // Per-stage flow: how much succeeds (continues downstream) and how much
    // fails (becomes the hop's fail ribbon). Token flow has no success/fail
    // split.
    const flowOf = (node) => {
        if (node.isUser || node.role === 'output') {
            return { success: 0, error: 0 };
        }
        if (metric === 'token') {
            const m = node.metrics || {};
            const value = (m.input_token_rate ?? 0) + (m.output_token_rate ?? 0);
            return { success: Number.isFinite(value) && value > 0 ? value : 0, error: 0 };
        }
        const m = node.metrics || {};
        let success = m.success_request_rate ?? null;
        let fail = m.failed_request_rate ?? null;
        if (success == null && fail == null && m.request_rate != null) {
            success = m.request_rate;
            fail = 0;
        }
        return {
            success: Number.isFinite(success) && success > 0 ? success : 0,
            error: Number.isFinite(fail) && fail > 0 ? fail : 0,
        };
    };

    const nodes = columns.flat();
    for (const node of nodes) node.flow = flowOf(node);

    // Endpoint flow: users emits the total ingress into the first stage, and
    // output consumes the last stage's successes and failures. With no shared
    // Failed sink, each node's inflow == outflow (success + fail both keep
    // flowing stage-to-stage as parallel ok/fail ribbons).
    const stageCols = columns.slice(1, -1);
    if (stageCols.length) {
        const first = stageCols[0];
        const last = stageCols[stageCols.length - 1];
        // Users -> first stage shows the client's *arrival* rate (requests the
        // client actually pushed into the queue), not the stage's own
        // processing rate. When the client stops sending, arrival is 0 and the
        // ingress ribbon collapses to 0 even if downstream stages are still
        // draining backlog — so it only falls back to the processing rate when
        // the backend didn't report an arrival rate at all.
        const ingress = first.reduce((sum, n) => sum + n.flow.success + n.flow.error, 0);
        const hasArrival = simulation && Number.isFinite(simulation.arrival_request_rate);
        const timeout = simulation && Number.isFinite(simulation.client_timeout_rate) && simulation.client_timeout_rate > 0
            ? simulation.client_timeout_rate
            : 0;
        const backend = simulation && Number.isFinite(simulation.backend_error_rate) && simulation.backend_error_rate > 0
            ? simulation.backend_error_rate
            : 0;
        columns[0][0].flow = {
            success: hasArrival ? Math.max(0, simulation.arrival_request_rate) : ingress,
            error: showErrors ? timeout + backend : 0,
        };
        // Remember the client-side failure split so the users -> first-stage
        // hop can render distinct timeout / 4xx fail ribbons.
        columns[0][0].clientTimeout = showErrors ? timeout : 0;
        columns[0][0].clientBackend = showErrors ? backend : 0;
        const outputNode = sinkCol.find((n) => n.role === 'output');
        outputNode.flow = {
            success: last.reduce((sum, n) => sum + n.flow.success, 0),
            error: last.reduce((sum, n) => sum + n.flow.error, 0),
        };
    }
    for (const node of nodes) node.total = node.flow.success + node.flow.error;

    const indexOfId = new Map(nodes.map((n, i) => [n.id, i]));

    // Success/fail chain: consecutive columns, distributing each source's
    // success and failure across the downstream column proportional to the
    // target's total. Idle links get a floor so the topology stays visible
    // (and labelable) at rest. Every adjacent hop therefore carries at least
    // two ribbons — one ok and one fail (plus distinct timeout / 4xx ribbons
    // on the users -> first-stage hop).
    const rawLinks = [];
    for (let ci = 0; ci < columns.length - 1; ci += 1) {
        const colA = columns[ci];
        const colB = columns[ci + 1];
        const totalB = colB.reduce((sum, n) => sum + (n.total || 0), 0);
        for (const a of colA) {
            for (const t of colB) {
                const share = totalB > 0 ? ((t.total || 0) / totalB) : 0;
                rawLinks.push({ source: a.id, target: t.id, status: 'success', realValue: (a.flow.success || 0) * share });
                if (!showErrors) continue;
                if (a.isUser) {
                    // Client-side failures (timeout / 4xx) ride the users ->
                    // first-stage hop and never reach vLLM, so they don't show
                    // up in any stage's Prometheus fail rate. Keep them as
                    // distinct fail ribbons alongside the ok ribbon, and fall
                    // back to a single zero fail ribbon so the hop always has
                    // at least ok + fail lines even when nothing failed.
                    const timeout = a.clientTimeout || 0;
                    const backend = a.clientBackend || 0;
                    if (timeout > 0) rawLinks.push({ source: a.id, target: t.id, status: 'error', failKind: 'timeout', realValue: timeout * share });
                    if (backend > 0) rawLinks.push({ source: a.id, target: t.id, status: 'error', failKind: 'backend', realValue: backend * share });
                    if (timeout === 0 && backend === 0) rawLinks.push({ source: a.id, target: t.id, status: 'error', failKind: 'stage', realValue: 0 });
                } else {
                    // Stage-level failures (abort/error at this stage) become
                    // the hop's fail ribbon, flowing toward the next stage.
                    rawLinks.push({ source: a.id, target: t.id, status: 'error', failKind: 'stage', realValue: (a.flow.error || 0) * share });
                }
            }
        }
    }

    const totalReal = rawLinks.reduce((sum, l) => sum + l.realValue, 0);
    const idle = totalReal <= 1e-9;
    const maxReal = rawLinks.reduce((max, l) => Math.max(max, l.realValue), 0);
    // Idle ribbons are deliberately wider (relative to real traffic) so their
    // "0" label remains legible.
    const idleFloor = maxReal > 0 ? maxReal * 0.1 : 1;

    const links = rawLinks.map((l) => {
        const isLive = l.realValue > 0;
        return {
            source: indexOfId.get(l.source),
            target: indexOfId.get(l.target),
            status: isLive ? l.status : (l.status === 'error' ? 'error' : 'idle'),
            failKind: l.failKind,
            realValue: l.realValue,
            value: isLive ? l.realValue : idleFloor,
        };
    });

    const unit = metric === 'token' ? 'tok/s' : 'req/s';

    const echartsNodes = columns.flatMap((col, depth) => col.map((node) => {
        const accent = ROLE_COLOR[node.role] || '#94a3b8';
        const isSink = depth === columns.length - 1;
        return {
            name: node.id,
            depth,
            role: node.role,
            fullName: node.label,
            shortLabel: node.shortLabel,
            isUser: node.isUser,
            metrics: node.metrics,
            itemStyle: { color: '#16161f', borderColor: accent, borderWidth: 1.5, borderRadius: 10 },
            label: {
                position: isSink ? 'left' : 'right',
                rich: nodeLabelRich(),
            },
        };
    }));

    const echartsLinks = links.map((l) => ({
        name: `${nodes[l.source].id}->${nodes[l.target].id}:${l.status}`,
        source: nodes[l.source].id,
        target: nodes[l.target].id,
        value: l.value,
        status: l.status,
        failKind: l.failKind,
        realValue: l.realValue,
        lineStyle: {
            color: LINK_COLOR[l.status] || LINK_COLOR.success,
            opacity: l.status === 'idle' ? 0.35 : 0.8,
            borderColor: FLOW_GAP_COLOR,
            borderWidth: 2,
        },
    }));

    const byId = new Map(echartsNodes.map((n) => [n.name, n]));

    const edgeLabel = (params) => {
        const link = params.data || {};
        if (link.status === 'idle') return '0';
        if (metric === 'token') return formatRate(link.realValue, unit);
        if (link.status === 'success') return `ok ${formatRate(link.realValue, unit)}`;
        const kind = link.failKind === 'timeout' ? 'timeout' : link.failKind === 'backend' ? '4xx' : 'fail';
        return `${kind} ${formatRate(link.realValue, unit)}`;
    };

    const endpointName = (node) => {
        if (node.isUser) return 'Users';
        if (node.role === 'output') {
            return ROLE_SHORT[node.role] || node.role;
        }
        return node.fullName || node.name;
    };

    const tooltip = (params) => {
        if (params.dataType === 'edge') {
            const link = params.data || {};
            const src = byId.get(link.source) || {};
            const tgt = byId.get(link.target) || {};
            const rows = [`<b>${endpointName(src)}</b> → <b>${endpointName(tgt)}</b>`, edgeLabel({ data: link })];
            if (link.status === 'error' && link.failKind === 'timeout') {
                rows.push('client timeout — no HTTP response');
            } else if (link.status === 'error' && link.failKind === 'backend') {
                rows.push('backend HTTP error (e.g. 400)');
            } else if (link.status === 'error' && link.failKind === 'stage') {
                rows.push('requests failed at this stage');
            }
            return rows.join('<br/>');
        }
        const node = params.data || {};
        const roleLabel = node.isUser ? 'Users' : (ROLE_SHORT[node.role] || node.role || '');
        const m = node.metrics || {};
        if (node.isUser || node.role === 'output') {
            return `<b>${roleLabel}</b>${node.fullName ? ` · ${node.fullName}` : ''}`;
        }
        const rows = [`<b>${roleLabel}</b>${node.fullName ? ` · ${node.fullName}` : ''}`];
        if (metric === 'token') {
            rows.push(`tokens: ${formatRate(m.input_token_rate, 'tok/s')} in · ${formatRate(m.output_token_rate, 'tok/s')} out`);
        } else {
            rows.push(`request: ${formatRate(m.request_rate, 'req/s')}`);
            rows.push(`ok: ${formatRate(m.success_request_rate, 'req/s')} · fail: ${formatRate(m.failed_request_rate, 'req/s')}`);
        }
        if (m.queue_length != null && Number.isFinite(m.queue_length)) {
            rows.push(`queue: ${formatQueue(m.queue_length)}`);
        }
        if (m.kv_cache_usage_perc != null && Number.isFinite(m.kv_cache_usage_perc)) {
            rows.push(`KV cache usage: ${formatPercent(m.kv_cache_usage_perc)}`);
        }
        if (m.prefix_cache_hit_rate != null && Number.isFinite(m.prefix_cache_hit_rate)) {
            rows.push(`prefix cache hit: ${formatPercent(m.prefix_cache_hit_rate)}`);
        }
        if (m.external_prefix_cache_hit_rate != null && Number.isFinite(m.external_prefix_cache_hit_rate)) {
            rows.push(`external prefix cache hit: ${formatPercent(m.external_prefix_cache_hit_rate)}`);
        }
        return rows.join('<br/>');
    };

    return {
        idle,
        option: {
            animationDuration: 200,
            animationDurationUpdate: 300,
            tooltip: {
                trigger: 'item',
                backgroundColor: 'rgba(15, 23, 42, 0.95)',
                borderColor: '#334155',
                borderWidth: 1,
                padding: [8, 12],
                textStyle: { color: '#e2e8f0', fontSize: 12 },
                formatter: tooltip,
            },
            series: [{
                type: 'sankey',
                left: 60,
                top: 28,
                right: 60,
                bottom: 28,
                nodeWidth: 40,
                nodeGap: 24,
                nodeAlign: 'justify',
                layoutIterations: 32,
                draggable: true,
                emphasis: { focus: 'adjacency' },
                data: echartsNodes,
                links: echartsLinks,
                label: {
                    show: true,
                    position: 'right',
                    distance: 8,
                    formatter: nodeLabelFormatter,
                },
                edgeLabel: {
                    show: true,
                    position: 'inside',
                    fontSize: 10,
                    fontWeight: 700,
                    color: '#ffffff',
                    textBorderColor: '#0f0f14',
                    textBorderWidth: 2,
                    formatter: edgeLabel,
                },
                itemStyle: {
                    color: '#16161f',
                    borderWidth: 1.5,
                    borderColor: '#475569',
                    borderRadius: 10,
                },
                lineStyle: {
                    color: 'source',
                    curveness: 0.5,
                },
            }],
        },
    };
}

// Computes the pixel position of each node card's center so a monochrome role
// glyph can be overlaid inside the card. Sankey labels render outside the card,
// so the icons are drawn as an HTML overlay on top of the canvas.
function computeNodeIcons(chart, nodes) {
    const byName = new Map();
    for (const node of nodes || []) {
        if (node && node.name) byName.set(node.name, node);
    }
    const model = chart.getModel();
    const series = model && model.getSeriesByIndex(0);
    const graph = series && series.getGraph();
    if (!graph) return [];
    // Sankey node layout coords are relative to the layout rect (which already
    // excludes the series' left/top margins), so the canvas position is offset
    // by layoutInfo.x/y. convertToPixel is an identity map for sankey, so add
    // the offset explicitly instead of relying on it.
    const layoutInfo = series.layoutInfo || { x: 0, y: 0 };
    const icons = [];
    graph.nodes.forEach((graphNode) => {
        const data = byName.get(graphNode.id);
        if (!data || !roleIconFor(data)) return;
        const layout = graphNode.getLayout();
        if (!layout || layout.dx == null) return;
        const x = layoutInfo.x + layout.x + layout.dx / 2;
        const y = layoutInfo.y + layout.y + layout.dy / 2;
        icons.push({ id: graphNode.id, x, y, role: data.role, isUser: data.isUser });
    });
    return icons;
}

function FlowMap({ data, metric, onRefresh }) {
    const containerRef = useRef(null);
    const chartRef = useRef(null);
    const scrollRef = useRef(null);
    const [containerWidth, setContainerWidth] = useState(FLOW_MAP_WIDTH);
    const [zoom, setZoom] = useState(1);
    const [nodeIcons, setNodeIcons] = useState([]);

    const zoomIn = () => setZoom((current) => Math.min(current + 0.25, 3));
    const zoomOut = () => setZoom((current) => Math.max(current - 0.25, 0.5));
    const fitView = () => setZoom(1);
    const resetView = () => {
        setZoom(1);
        if (onRefresh) onRefresh();
    };

    const { option, idle } = useMemo(() => {
        const present = (data.components || []).filter((component) => component.present);
        return buildSankeyOption(present, metric, data.simulation);
    }, [data, metric]);
    const nodeData = useMemo(() => (option.series[0]?.data) || [], [option]);

    useEffect(() => {
        if (!containerRef.current) return undefined;
        const chart = echarts.init(containerRef.current);
        chartRef.current = chart;
        const onResize = () => chart.resize();
        window.addEventListener('resize', onResize);
        return () => {
            window.removeEventListener('resize', onResize);
            chart.dispose();
            chartRef.current = null;
        };
    }, []);

    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return undefined;
        const update = () => setContainerWidth(el.clientWidth || FLOW_MAP_WIDTH);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        chart.setOption(option);
        setNodeIcons(computeNodeIcons(chart, nodeData));
    }, [option, nodeData]);

    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        chart.resize();
        setNodeIcons(computeNodeIcons(chart, nodeData));
    }, [zoom, containerWidth, nodeData]);

    const width = containerWidth;
    const height = FLOW_MAP_HEIGHT;

    return (
        <div className="w-full">
            <div className="mb-3 flex items-center justify-end gap-1">
                <FlowToolButton label="Zoom in" onClick={zoomIn}><ZoomIn size={15} /></FlowToolButton>
                <FlowToolButton label="Zoom out" onClick={zoomOut}><ZoomOut size={15} /></FlowToolButton>
                <FlowToolButton label="Reset view" active={zoom === 1} onClick={resetView}><RotateCcw size={15} /></FlowToolButton>
                <FlowToolButton label="Fit view" onClick={fitView}><Maximize2 size={15} /></FlowToolButton>
            </div>
            <div className="relative min-w-0 overflow-hidden rounded-xl border border-slate-800/60 bg-slate-950/50">
                <div ref={scrollRef} className="overflow-auto" style={{ maxHeight: height + 24 }}>
                    <div className="relative">
                        <div ref={containerRef} style={{ width: width * zoom, height: height * zoom, backgroundColor: FLOW_GAP_COLOR }} />
                        {nodeIcons.map(({ id, x, y, role, isUser }) => {
                            const Icon = roleIconFor({ role, isUser });
                            return (
                                <div
                                    key={id}
                                    className="pointer-events-none absolute flex -translate-x-1/2 -translate-y-1/2 items-center justify-center text-slate-100"
                                    style={{ left: x, top: y }}
                                >
                                    <Icon size={13} strokeWidth={2.25} />
                                </div>
                            );
                        })}
                        {idle && (
                            <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 whitespace-nowrap rounded-full border border-slate-700/60 bg-slate-900/80 px-3 py-1 font-mono text-[11px] text-slate-300">
                                No traffic in the last 2m — pipeline topology shown at rest
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
function MetricToggle({ value, onChange }) {
    const options = [
        { value: 'request', label: 'Request' },
        { value: 'token', label: 'Token' },
    ];
    return (
        <div className="inline-flex items-center gap-1 rounded-lg border border-slate-700/70 bg-slate-900/60 p-1" role="tablist" aria-label="Flow metric">
            {options.map((option) => {
                const active = option.value === value;
                return (
                    <button
                        key={option.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => onChange(option.value)}
                        className={`rounded-md px-3 py-1 text-xs font-semibold transition-colors ${
                            active ? 'bg-cyan-500/20 text-cyan-200 ring-1 ring-cyan-400/40' : 'text-slate-400 hover:text-slate-200'
                        }`}
                    >
                        {option.label}
                    </button>
                );
            })}
        </div>
    );
}

export function DeploymentProfilingPanel({ clusterId, deployment, onBack }) {
    const [data, setData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [metric, setMetric] = useState('request');
    const [activeTab, setActiveTab] = useState('flow-map');

    useEffect(() => {
        if (!clusterId || !deployment) return undefined;
        let cancelled = false;
        let timer = null;
        const load = async (silent = false) => {
            if (!silent) setLoading(true);
            try {
                const payload = await getDeploymentFlowMap(clusterId, deployment.run_id, deployment.case_id);
                if (cancelled) return;
                setData(payload);
                setError(null);
            } catch (nextError) {
                if (!cancelled) setError(nextError.message);
            } finally {
                if (!cancelled) setLoading(false);
            }
            // Real-time refresh: re-schedule after each response instead of a
            // fixed interval so slow backends never overlap in-flight requests.
            if (!cancelled) {
                timer = window.setTimeout(() => load(true), FLOW_REFRESH_MS);
            }
        };
        load();
        return () => {
            cancelled = true;
            if (timer) window.clearTimeout(timer);
        };
    }, [clusterId, deployment]);

    const refresh = () => {
        getDeploymentFlowMap(clusterId, deployment.run_id, deployment.case_id)
            .then((payload) => { setData(payload); setError(null); })
            .catch((nextError) => setError(nextError.message));
    };

    const presentCount = (data?.components || []).filter((component) => component.present).length;

    return (
        <section className="relative overflow-hidden rounded-2xl border border-slate-800/80 bg-gradient-to-br from-slate-900/80 via-slate-900/40 to-slate-950/90 p-5 shadow-xl backdrop-blur-xl">
            <div className="relative">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                        <Button variant="ghost" size="sm" onClick={onBack} className="px-2" aria-label="Back to deployments">
                            <ArrowLeft size={16} />
                        </Button>
                        <div>
                            <div className="flex items-center gap-2">
                                <SectionLabel tone="violet">Deployment profiling</SectionLabel>
                                {data?.prometheus_reachable === false && (
                                    <Badge tone="warning" size="xs">Prometheus unreachable</Badge>
                                )}
                            </div>
                            <p className="mt-1 font-mono text-xs text-slate-400">
                                {deployment?.name || '—'}
                                {deployment?.namespace ? ` · ${deployment.namespace}` : ''}
                            </p>
                        </div>
                    </div>
                    <MetricToggle value={metric} onChange={setMetric} />
                </div>

                <div
                    className="mb-4 inline-flex flex-wrap items-center gap-1 rounded-2xl border border-slate-800/80 bg-slate-900/50 p-1.5"
                    role="tablist"
                    aria-label="Profiling angle"
                >
                    {PROFILING_TABS.map((tab) => {
                        const active = tab.value === activeTab;
                        const Icon = tab.icon;
                        return (
                            <button
                                key={tab.value}
                                type="button"
                                role="tab"
                                aria-selected={active}
                                onClick={() => setActiveTab(tab.value)}
                                className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-all ${
                                    active
                                        ? 'bg-gradient-to-r from-violet-500/20 to-cyan-500/15 text-white ring-1 ring-violet-400/30'
                                        : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-100'
                                }`}
                            >
                                <Icon className={`h-4 w-4 ${active ? 'text-violet-300' : 'text-slate-500'}`} />
                                {tab.label}
                            </button>
                        );
                    })}
                </div>

                {error && (
                    <div role="alert" className="mb-4 flex items-start gap-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300">
                        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                        <span>{error}</span>
                    </div>
                )}

                {data?.message && presentCount > 0 && (
                    <div role="status" className="mb-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-300">
                        {data.message}
                    </div>
                )}

                {loading && !data ? (
                    <LoadingState label="Building flow map…" />
                ) : presentCount === 0 ? (
                    <EmptyState
                        icon={<Activity className="h-10 w-10" />}
                        title="No serving components found"
                        message={data?.message || 'This deployment has no EPP, prefill, or decode components to visualize.'}
                    />
                ) : (
                    <div className="rounded-xl border border-slate-800/60 bg-slate-950/50 p-4">
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-xs text-slate-400">
                                <Activity size={14} className="text-cyan-300" />
                                <span>
                                    Ribbon width is proportional to {metric === 'token' ? 'token throughput' : 'request rate'}.
                                </span>
                                <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-amber-300">
                                    <span className="relative flex h-1.5 w-1.5">
                                        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-amber-400" />
                                    </span>
                                    Sampled every 5s
                                </span>
                            </div>
                            {metric === 'request' && (
                                <div className="flex items-center gap-4 text-[10px] uppercase tracking-wider text-slate-500">
                                    <span className="flex items-center gap-1.5"><span className="h-1 w-6 rounded bg-gradient-to-r from-lime-400 to-green-500" /> success</span>
                                    <span className="flex items-center gap-1.5"><span className="h-1 w-6 rounded bg-gradient-to-r from-red-400 to-red-700" /> failed</span>
                                </div>
                            )}
                        </div>
                        <FlowMap data={data} metric={metric} onRefresh={refresh} />
                    </div>
                )}
            </div>
        </section>
    );
}
