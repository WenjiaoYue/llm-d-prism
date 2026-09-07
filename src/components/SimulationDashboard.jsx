// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
    Area,
    AreaChart,
    Brush,
    CartesianGrid,
    ComposedChart,
    Line,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts';
import {
    Activity,
    AlertTriangle,
    ArrowRight,
    ChevronLeft,
    ChevronRight,
    Clock3,
    Download,
    FileJson,
    Gauge,
    Info,
    MessageSquareText,
    Plus,
    Play,
    RefreshCw,
    Search,
    Server,
    SlidersHorizontal,
    Square,
    Trash2,
    X,
} from 'lucide-react';
import {
    Badge,
    Button,
    EmptyState,
    Input,
    Label,
    Modal,
    ModuleHeader,
    ModulePage,
    Panel,
    Select,
    Spinner,
    StatusChip,
    Textarea,
    ToggleGroup,
} from './ui';
import { MultiSelectDropdown } from './common';
import { downloadFile } from '../utils/download';
import { getDeploymentExecutions } from './OptimizationWorkspace/remoteDeployBackend';
import SimulationIcon from './SimulationIcon';

const FALLBACK_SCENARIOS = [
    { value: 'chat', label: 'Chat' },
    { value: 'api-calling', label: 'Tool & API Use' },
    { value: 'coding', label: 'Code Generation' },
];
const RESPONSE_CODE_ISSUE_PAGE_SIZE = 50;
const SCENARIO_LABELS = Object.fromEntries(
    FALLBACK_SCENARIOS.map((scenario) => [scenario.value, scenario.label]),
);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'stopped']);
const RUNNING_STATUSES = new Set(['queued', 'pending', 'running', 'stopping', 'cancelling']);
const STOPPABLE_STATUSES = new Set(['queued', 'pending', 'running']);

function arrayFrom(payload, keys) {
    if (Array.isArray(payload)) return payload;
    for (const key of keys) {
        if (Array.isArray(payload?.[key])) return payload[key];
    }
    return [];
}

function scenarioOptions(payload) {
    const items = arrayFrom(payload, ['scenarios', 'items', 'data']);
    if (!items.length) return FALLBACK_SCENARIOS;
    return items.map((item) => {
        if (typeof item === 'string') return { value: item, label: scenarioDisplayName(item) };
        const value = item.value || item.id || item.name || item.slug || item.label;
        return {
            ...item,
            value,
            label: SCENARIO_LABELS[value] || item.label || item.display_name || item.name || value,
        };
    }).filter((item) => item.value);
}

function unwrapTask(payload) {
    return payload?.task || payload?.data?.task || payload?.data || payload;
}

function apiError(payload, fallback) {
    const detail = payload?.detail || payload?.error || payload?.message;
    if (Array.isArray(detail)) {
        return detail.map((item) => item.msg || item.message || JSON.stringify(item)).join('; ');
    }
    return typeof detail === 'string' ? detail : fallback;
}

async function requestJson(url, options) {
    const token = localStorage.getItem('prism_github_access_token');
    const headers = new Headers(options?.headers);
    if (token) headers.set('X-Prism-Github-Token', token);
    const response = await fetch(url, { ...options, headers });
    let payload = null;
    try {
        payload = await response.json();
    } catch {
        payload = null;
    }
    if (!response.ok) throw new Error(apiError(payload, `${response.status} ${response.statusText}`));
    return payload;
}

function numberAt(source, paths) {
    for (const path of paths) {
        const value = path.split('.').reduce((current, key) => current?.[key], source);
        if (value !== undefined && value !== null && value !== '') {
            const numeric = Number(value);
            if (Number.isFinite(numeric)) return numeric;
        }
    }
    return null;
}

function formatNumber(value, suffix = '') {
    if (value === null || value === undefined) return '—';
    const formatted = Math.abs(value) >= 1000
        ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, notation: 'compact' }).format(value)
        : new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value);
    return `${formatted}${suffix}`;
}

function formatMilliseconds(value) {
    if (value === null || value === undefined) return '—';
    return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)} ms`;
}

function formatCount(value) {
    if (value === null || value === undefined) return '—';
    return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
}

function formatBytes(value) {
    if (!Number.isFinite(Number(value))) return null;
    const bytes = Number(value);
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
    return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function displayName(value) {
    return String(value || '')
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (character) => character.toUpperCase());
}

function taskBackend(task) {
    return task?.simulation?.backend || task?.backend || task?.result?.backend || '—';
}

function taskDataset(task) {
    const explicit = task?.dataset || task?.prompt?.dataset?.name;
    if (explicit) return explicit;
    const tracePath = task?.prompt?.trace?.path || task?.trace_path;
    return tracePath ? tracePath.split('/').filter(Boolean).pop() : '—';
}

function taskStatusChip(status) {
    const normalized = String(status || '').toLowerCase();
    if (normalized === 'completed') return 'verified';
    if (normalized === 'running') return 'running';
    if (['queued', 'pending', 'stopping', 'cancelling'].includes(normalized)) return 'pending';
    return normalized || 'inactive';
}

function taskMetrics(task) {
    const summary = task?.result?.summary || task?.live_summary || task?.summary || {};
    const backendOptions = task?.simulation?.backend_options || task?.backend_options || {};
    let totalRequests = numberAt(summary, ['total_requests', 'requests_total', 'request_count']);
    let failedRequests = numberAt(summary, ['failed_requests', 'requests_failed', 'error_count']);
    if ((totalRequests === null || failedRequests === null) && Array.isArray(summary.completion_timeline)) {
        const totals = summary.completion_timeline.reduce((current, point) => ({
            total: current.total + Number(point.completed_requests || 0),
            failed: current.failed + Number(point.failed_requests || 0),
        }), { total: 0, failed: 0 });
        totalRequests = totals.total;
        failedRequests = totals.failed;
    }
    const ttftSloSeconds = numberAt(backendOptions, ['ttft_slo']);
    const tpotSloSeconds = numberAt(backendOptions, ['tpot_slo']);
    const errorRateSlo = numberAt(backendOptions, ['error_rate_slo']);
    return {
        requestRate: numberAt(summary, ['request_throughput.avg', 'throughput_rps', 'requests_per_second']),
        errorRate: totalRequests > 0 && failedRequests !== null
            ? failedRequests / totalRequests * 100
            : null,
        ttft: numberAt(summary, ['ttft.mean_ms', 'time_to_first_token.avg', 'ttft_ms']),
        tpot: numberAt(summary, ['tpot.mean_ms', 'inter_token_latency.avg', 'tpot_ms']),
        ttftSloMs: ttftSloSeconds === null ? null : ttftSloSeconds * 1000,
        tpotSloMs: tpotSloSeconds === null ? null : tpotSloSeconds * 1000,
        errorRateSlo,
    };
}

function findNamedSection(source, pattern) {
    if (!source || typeof source !== 'object') return null;
    for (const [key, value] of Object.entries(source)) {
        if (pattern.test(key) && value !== undefined && value !== null) return { [key]: value };
    }
    return null;
}

function JsonBlock({ value }) {
    if (value === undefined || value === null) return null;
    return (
        <pre className="overflow-auto rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-[11px] leading-relaxed text-slate-300">
            {JSON.stringify(value, null, 2)}
        </pre>
    );
}

function formatTimestamp(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function formatDurationSeconds(value) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds < 0) return '—';
    const totalSeconds = Math.round(seconds);
    if (totalSeconds < 60) return `${totalSeconds} s`;
    if (totalSeconds < 3600) {
        const minutes = Math.floor(totalSeconds / 60);
        const remainingSeconds = totalSeconds % 60;
        return remainingSeconds ? `${minutes} min ${remainingSeconds} s` : `${minutes} min`;
    }
    const hours = Math.floor(totalSeconds / 3600);
    const remainingMinutes = Math.floor((totalSeconds % 3600) / 60);
    return remainingMinutes ? `${hours} h ${remainingMinutes} min` : `${hours} h`;
}

function formatDuration(task, summary, nowMs = Date.now()) {
    const running = RUNNING_STATUSES.has(String(task?.status || '').toLowerCase());
    if (running) {
        const elapsed = String(task?.progress_message || '').match(
            /Simulation running\s*·\s*([\d.]+)s elapsed/
        );
        if (elapsed) return formatDurationSeconds(Number(elapsed[1]));
        // The dashboard clock is anchored to when the backend tool
        // (aiperf/trace-replayer) actually became ready and started running,
        // not to when the task was picked up — pod launch, data staging, and
        // on-demand tool installation shouldn't make the timer appear to be
        // running before there's really anything to measure.
        if (task?.execution_started_at) {
            const start = new Date(task.execution_started_at);
            const elapsedSeconds = (new Date(nowMs).getTime() - start.getTime()) / 1000;
            if (Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0) {
                return formatDurationSeconds(elapsedSeconds);
            }
        }
        return 'Preparing…';
    }
    if (task?.started_at) {
        const start = new Date(task.started_at);
        const end = task.completed_at ? new Date(task.completed_at) : new Date(nowMs);
        const elapsedSeconds = (end.getTime() - start.getTime()) / 1000;
        if (Number.isFinite(elapsedSeconds) && elapsedSeconds >= 0) {
            return formatDurationSeconds(elapsedSeconds);
        }
    }
    const reported = numberAt(summary, ['duration_seconds', 'benchmark_duration.avg', 'duration']);
    return reported === null ? '—' : formatDurationSeconds(reported);
}

function metricDistribution(source) {
    if (!source || typeof source !== 'object') return [];
    return [
        ['Mean', numberAt(source, ['mean_ms', 'avg_ms', 'mean', 'avg'])],
        ['P50', numberAt(source, ['p50_ms', 'p50'])],
        ['P90', numberAt(source, ['p90_ms', 'p90'])],
        ['P95', numberAt(source, ['p95_ms', 'p95'])],
        ['P99', numberAt(source, ['p99_ms', 'p99'])],
        ['Max', numberAt(source, ['max_ms', 'max'])],
    ].filter(([, value]) => value !== null);
}

function MetricBars({ series, emptyMessage = 'No distribution data is available yet.' }) {
    const rows = series.flatMap(({ label, values, tone = 'bg-cyan-400' }) => (
        metricDistribution(values).map(([stat, value]) => ({ label: `${label} ${stat}`, value, tone }))
    ));
    const maximum = Math.max(...rows.map((row) => row.value), 0);
    if (!rows.length) return <p className="py-10 text-center text-xs text-slate-500">{emptyMessage}</p>;
    return (
        <div className="space-y-2.5">
            {rows.map((row) => (
                <div key={row.label} className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-3 text-[11px]">
                    <span className="truncate text-slate-400">{row.label}</span>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                        <div className={`h-full rounded-full ${row.tone}`} style={{ width: maximum > 0 ? `${Math.max(2, row.value / maximum * 100)}%` : '2%' }} />
                    </div>
                    <span className="min-w-16 text-right font-mono text-slate-300">{formatMilliseconds(row.value)}</span>
                </div>
            ))}
        </div>
    );
}

function StatisticsPanel({ title, values }) {
    const rows = metricDistribution(values);
    return (
        <Panel title={title}>
            {rows.length ? (
                <dl className="divide-y divide-slate-800">
                    {rows.map(([label, value]) => (
                        <div key={label} className="flex items-center justify-between py-2 text-xs">
                            <dt className="text-slate-500">{label}</dt>
                            <dd className="font-mono font-semibold text-slate-200">{formatMilliseconds(value)}</dd>
                        </div>
                    ))}
                </dl>
            ) : <p className="text-xs text-slate-500">No statistics are available yet.</p>}
        </Panel>
    );
}

function DetailCard({ label, value, accent = 'text-slate-100', detail }) {
    return (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{label}</div>
            <div className={`mt-1 break-words text-xl font-bold ${accent}`}>{value ?? '—'}</div>
            {detail && <div className="mt-1 text-[10px] text-slate-500">{detail}</div>}
        </div>
    );
}

function ConfigurationGroup({ title, items }) {
    const visibleItems = items.filter(([, value]) => value !== null && value !== undefined && value !== '');
    if (!visibleItems.length) return null;
    return (
        <section className="rounded-lg border border-slate-800 bg-slate-950/35 p-4">
            <h4 className="mb-3 text-[10px] font-bold uppercase tracking-wider text-slate-500">{title}</h4>
            <dl className="grid gap-x-5 gap-y-3 text-xs sm:grid-cols-2">
                {visibleItems.map(([label, value]) => (
                    <div key={label} className={label === 'Trace path' || label === 'Endpoint' ? 'sm:col-span-2' : ''}>
                        <dt className="text-slate-600">{label}</dt>
                        <dd className="mt-0.5 break-all text-slate-200">{value}</dd>
                    </div>
                ))}
            </dl>
        </section>
    );
}

const EMPTY_ADVANCED_FILTERS = {
    backend: '',
    model: '',
    dataset: '',
    traceFormat: '',
    endpoint: '',
    createdAfter: '',
    createdBefore: '',
};

const TASK_WIZARD_STEPS = [
    'Benchmark & Endpoint',
    'Scenario & Prompt',
    'Load & Backend',
    'Task Details',
];

const AIPERF_OPTION_FORM_KEYS = {
    random_seed: 'randomSeed',
    num_profile_runs: 'numProfileRuns',
    profile_run_cooldown_seconds: 'profileRunCooldownSeconds',
    concurrency: 'aiperfConcurrency',
    max_context_length: 'maxContextLength',
    trace_idle_gap_cap_seconds: 'traceIdleGapCapSeconds',
};

function LatencyMetricTimeline({ title, metric, data, color }) {
    return (
        <Panel title={title}>
            {data.length > 0 ? (
                <>
                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-blue-400 bg-blue-400/20" />Request arrival rate</span>
                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2" style={{ borderColor: color, backgroundColor: `${color}26` }} />Average {metric}</span>
                        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3" style={{ backgroundColor: color }} />P95 {metric}</span>
                    </div>
                    <div className="h-64 w-full">
                        <ResponsiveContainer width="100%" height="100%">
                            <ComposedChart data={data} margin={{ top: 8, right: 16, left: 0, bottom: 4 }}>
                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                <XAxis dataKey="time_seconds" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(value) => `${formatNumber(value)}s`} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                <YAxis yAxisId="pressure" width={52} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" label={{ value: 'req/s', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }} />
                                <YAxis yAxisId="metric" orientation="right" width={56} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" label={{ value: 'ms', angle: 90, position: 'insideRight', fill: '#64748b', fontSize: 10 }} />
                                <Tooltip
                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                    formatter={(value, name) => [name === 'Request arrival rate' ? formatNumber(value, ' req/s') : formatMilliseconds(value), name]}
                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                />
                                <Area yAxisId="pressure" type="monotone" dataKey="request_arrival_rps" name="Request arrival rate" stroke="#60a5fa" strokeWidth={2} fill="#60a5fa" fillOpacity={0.14} dot={false} isAnimationActive={false} />
                                <Area yAxisId="metric" type="monotone" dataKey="average_latency_ms" name={`Average ${metric}`} stroke={color} strokeWidth={2} fill={color} fillOpacity={0.14} connectNulls dot={false} isAnimationActive={false} />
                                <Line yAxisId="metric" type="monotone" dataKey="p95_latency_ms" name={`P95 ${metric}`} stroke={color} strokeWidth={2} strokeDasharray="5 3" connectNulls dot={false} isAnimationActive={false} />
                            </ComposedChart>
                        </ResponsiveContainer>
                    </div>
                </>
            ) : <p className="py-12 text-center text-xs text-slate-500">No per-request {metric} timestamps are available.</p>}
        </Panel>
    );
}

const HEATMAP_COLORS = ['#a78bfa', '#60a5fa', '#34d399', '#fb7185'];

function heatmapColor(value) {
    const position = Math.max(0, Math.min(1, value)) * (HEATMAP_COLORS.length - 1);
    const startIndex = Math.min(Math.floor(position), HEATMAP_COLORS.length - 2);
    const progress = position - startIndex;
    const channels = HEATMAP_COLORS.slice(startIndex, startIndex + 2).map((color) => (
        [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16))
    ));
    return `rgb(${channels[0].map((channel, index) => (
        Math.round(channel + (channels[1][index] - channel) * progress)
    )).join(' ')})`;
}

function LatencyHeatmap({ title, metric, data }) {
    const cells = Array.isArray(data?.cells) ? data.cells : [];
    if (!cells.length) {
        return (
            <Panel title={title}>
                <p className="py-12 text-center text-xs text-slate-500">
                    No per-request {metric} and sequence-length data are available.
                </p>
            </Panel>
        );
    }

    const width = 800;
    const height = 256;
    const margin = { top: 12, right: 24, bottom: 48, left: 76 };
    const plotWidth = width - margin.left - margin.right;
    const plotHeight = height - margin.top - margin.bottom;
    const maximumTime = Math.max(...cells.map((cell) => Number(cell.end_seconds)));
    const minimumSequence = Math.min(...cells.map((cell) => Number(cell.sequence_length_start)));
    const maximumSequence = Math.max(...cells.map((cell) => Number(cell.sequence_length_end)));
    const sequenceRange = Math.max(1, maximumSequence - minimumSequence);
    const minimumMetric = Number(data.minimum_metric_ms);
    const maximumMetric = Number(data.maximum_metric_ms);
    const metricRange = Math.max(0.001, maximumMetric - minimumMetric);
    const x = (value) => margin.left + (Number(value) / Math.max(0.001, maximumTime)) * plotWidth;
    const y = (value) => margin.top + ((maximumSequence - Number(value)) / sequenceRange) * plotHeight;
    const xTicks = Array.from({ length: 5 }, (_, index) => maximumTime * index / 4);
    const yTicks = Array.from({ length: 5 }, (_, index) => minimumSequence + sequenceRange * index / 4);
    const sequenceLabel = data.sequence_length === 'input'
        ? 'Input sequence length'
        : `${data.sequence_length_source === 'requested' ? 'Requested ' : ''}output sequence length`;

    return (
        <Panel title={title}>
            <div className="w-full overflow-x-auto">
                <svg viewBox={`0 0 ${width} ${height}`} className="h-64 min-w-[640px] w-full" role="img" aria-label={`${metric} heatmap by time and ${sequenceLabel.toLowerCase()}`}>
                    <rect x={margin.left} y={margin.top} width={plotWidth} height={plotHeight} fill="#020617" stroke="#334155" />
                    {xTicks.map((tick) => (
                        <g key={`x-${tick}`}>
                            <line x1={x(tick)} x2={x(tick)} y1={margin.top} y2={margin.top + plotHeight} stroke="#1e293b" strokeDasharray="3 3" />
                            <text x={x(tick)} y={height - 25} textAnchor="middle" fill="#64748b" fontSize="11">{formatNumber(tick)}s</text>
                        </g>
                    ))}
                    {yTicks.map((tick) => (
                        <g key={`y-${tick}`}>
                            <line x1={margin.left} x2={margin.left + plotWidth} y1={y(tick)} y2={y(tick)} stroke="#1e293b" strokeDasharray="3 3" />
                            <text x={margin.left - 9} y={y(tick) + 4} textAnchor="end" fill="#64748b" fontSize="11">{formatNumber(tick)}</text>
                        </g>
                    ))}
                    {cells.map((cell) => {
                        const normalized = (Number(cell.average_metric_ms) - minimumMetric) / metricRange;
                        const cellX = x(cell.start_seconds);
                        const cellY = y(cell.sequence_length_end);
                        const cellWidth = Math.max(1, x(cell.end_seconds) - cellX);
                        const cellHeight = Math.max(1, y(cell.sequence_length_start) - cellY);
                        return (
                            <rect
                                key={`${cell.start_seconds}-${cell.sequence_length_start}`}
                                x={cellX}
                                y={cellY}
                                width={cellWidth}
                                height={cellHeight}
                                fill={heatmapColor(normalized)}
                                stroke="#020617"
                                strokeWidth="0.5"
                            >
                                <title>
                                    {`Time ${formatNumber(cell.start_seconds)}–${formatNumber(cell.end_seconds)}s\n${sequenceLabel} ${formatNumber(cell.sequence_length_start)}–${formatNumber(cell.sequence_length_end)} tokens\nAverage ${metric} ${formatMilliseconds(cell.average_metric_ms)}\n${formatCount(cell.request_count)} requests`}
                                </title>
                            </rect>
                        );
                    })}
                    <text x={margin.left + plotWidth / 2} y={height - 5} textAnchor="middle" fill="#94a3b8" fontSize="11">Elapsed time</text>
                    <text transform={`translate(16 ${margin.top + plotHeight / 2}) rotate(-90)`} textAnchor="middle" fill="#94a3b8" fontSize="11">{sequenceLabel} (tokens)</text>
                </svg>
            </div>
            <div className="mt-2 flex items-center justify-end gap-2 text-[10px] text-slate-500">
                <span>{formatMilliseconds(minimumMetric)}</span>
                <span
                    className="h-2.5 w-28 rounded-sm"
                    style={{ background: `linear-gradient(90deg, ${HEATMAP_COLORS.join(', ')})` }}
                />
                <span>{formatMilliseconds(maximumMetric)}</span>
            </div>
        </Panel>
    );
}

function createShortId() {
    return globalThis.crypto?.randomUUID?.().slice(0, 8)
        || Date.now().toString(36).slice(-8);
}

function scenarioDisplayName(value) {
    return SCENARIO_LABELS[value] || displayName(value);
}

function backendOptionLabel(key) {
    if (key === 'ttft_slo') return 'TTFT SLO';
    if (key === 'tpot_slo') return 'TPOT SLO';
    if (key === 'error_rate_slo') return 'Error Rate SLO';
    return displayName(key);
}

function backendOptionValue(key, value) {
    if (key === 'ttft_slo' || key === 'tpot_slo') {
        return `${formatNumber(Number(value) * 1000)} ms`;
    }
    if (key === 'error_rate_slo') return `${formatNumber(Number(value))}%`;
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function responseStatusGuidance(statusCode) {
    if (statusCode === null || statusCode === undefined) return 'The request failed before an HTTP response code was available.';
    if (statusCode === 401 || statusCode === 403) return 'Check authentication, authorization, or tenant policy.';
    if (statusCode === 429) return 'The endpoint rate-limited requests; reduce or control offered load.';
    if (statusCode === 500) return 'The serving application encountered an internal error.';
    if (statusCode === 502 || statusCode === 503) return 'Check the upstream provider, gateway, availability, or failover path.';
    if (statusCode >= 400 && statusCode < 500) return 'The endpoint rejected the request; inspect request and policy details.';
    if (statusCode >= 500) return 'The server or an upstream dependency failed to serve the request.';
    return 'Inspect the response and task log for this status code.';
}

export default function SimulationDashboard({ onToggleMobileNav, embedded = false }) {
    const [backends, setBackends] = useState([]);
    const [scenarios, setScenarios] = useState(FALLBACK_SCENARIOS);
    const [datasets, setDatasets] = useState([]);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState('');
    const [errors, setErrors] = useState([]);
    const [actionError, setActionError] = useState('');
    const [datasetDownloadError, setDatasetDownloadError] = useState('');
    const [downloading, setDownloading] = useState(false);
    const [downloadingArtifact, setDownloadingArtifact] = useState('');
    const [artifactDownloadError, setArtifactDownloadError] = useState('');
    const [timeline, setTimeline] = useState(null);
    const [timelineLoading, setTimelineLoading] = useState(false);
    const [timelineError, setTimelineError] = useState('');
    const [timelineSelection, setTimelineSelection] = useState({ startIndex: 0, endIndex: 0 });
    const [endpointClusters, setEndpointClusters] = useState([]);
    const [endpointClustersLoading, setEndpointClustersLoading] = useState(false);
    const [endpointDeployments, setEndpointDeployments] = useState([]);
    const [endpointDeploymentsLoading, setEndpointDeploymentsLoading] = useState(false);
    const [endpointDeploymentError, setEndpointDeploymentError] = useState('');
    const [connectingDeployment, setConnectingDeployment] = useState(false);
    const [endpointModels, setEndpointModels] = useState([]);
    const [modelsLoading, setModelsLoading] = useState(false);
    const [modelDiscoveryError, setModelDiscoveryError] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [stoppingTaskId, setStoppingTaskId] = useState('');
    const [rerunningTaskId, setRerunningTaskId] = useState('');
    const [deletingTaskId, setDeletingTaskId] = useState('');
    const [taskPendingDelete, setTaskPendingDelete] = useState(null);
    const [deleteError, setDeleteError] = useState('');
    const [returnToTaskDetails, setReturnToTaskDetails] = useState(false);
    const [tasks, setTasks] = useState([]);
    const [total, setTotal] = useState(0);
    const [counts, setCounts] = useState({
        queued: 0, running: 0, completed: 0, failed: 0, cancelled: 0,
    });
    const [listLoading, setListLoading] = useState(true);
    const [page, setPage] = useState(0);
    const [pageSize, setPageSize] = useState(7);
    const [statusFilter, setStatusFilter] = useState('');
    const [searchInput, setSearchInput] = useState('');
    const [search, setSearch] = useState('');
    const [advancedFilters, setAdvancedFilters] = useState(EMPTY_ADVANCED_FILTERS);
    const [draftAdvancedFilters, setDraftAdvancedFilters] = useState(EMPTY_ADVANCED_FILTERS);
    const [isAdvancedOpen, setIsAdvancedOpen] = useState(false);
    const [facets, setFacets] = useState({
        backends: [], models: [], datasets: [], trace_formats: [], endpoints: [],
    });
    const [isNewTaskOpen, setIsNewTaskOpen] = useState(false);
    const [wizardStep, setWizardStep] = useState(0);
    const [taskNameSuffix, setTaskNameSuffix] = useState('');
    const [isTaskDetailOpen, setIsTaskDetailOpen] = useState(false);
    const [detailTab, setDetailTab] = useState('summary');
    const [task, setTask] = useState(null);
    const [selectedResponseCode, setSelectedResponseCode] = useState(undefined);
    const [responseCodeIssues, setResponseCodeIssues] = useState([]);
    const [responseCodeIssueTotal, setResponseCodeIssueTotal] = useState(0);
    const [responseCodeIssuePage, setResponseCodeIssuePage] = useState(0);
    const [responseCodeIssuesLoading, setResponseCodeIssuesLoading] = useState(false);
    const [responseCodeIssuesError, setResponseCodeIssuesError] = useState('');
    const selectedTaskIdRef = useRef(null);
    const modelDiscoveryRequestRef = useRef(0);
    const taskLogRef = useRef(null);
    const [form, setForm] = useState({
        scenario: 'chat',
        backend: 'aiperf',
        dataset: '',
        tracePath: '',
        traceFormat: '',
        endpointMode: 'deployment',
        endpointClusterId: '',
        endpointDeployment: '',
        endpointUrl: '',
        modelName: '',
        runName: '',
        description: '',
        durationSeconds: '60',
        scaleFactor: '1',
        traceStartSeconds: '0',
        traceEndSeconds: '',
        traceTimeoutSeconds: '3600',
        numProducer: '16',
        channelCapacity: '32',
        threads: '32',
        ttftSlo: '',
        tpotSlo: '',
        errorRateSlo: '',
        earlyStopErrorThreshold: '',
        randomSeed: '',
        numProfileRuns: '1',
        profileRunCooldownSeconds: '',
        aiperfConcurrency: '1',
        maxContextLength: '',
        traceIdleGapCapSeconds: '',
    });

    const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

    const resetModelDiscovery = useCallback(() => {
        modelDiscoveryRequestRef.current += 1;
        setEndpointModels([]);
        setModelDiscoveryError('');
        setModelsLoading(false);
    }, []);

    const chooseEndpointMode = (value) => {
        setEndpointDeploymentError('');
        setEndpointDeployments([]);
        resetModelDiscovery();
        setForm((current) => ({
            ...current,
            endpointMode: value,
            endpointClusterId: '',
            endpointDeployment: '',
            endpointUrl: '',
            modelName: '',
        }));
        if (value === 'deployment') void loadEndpointClusters();
    };

    const discoverEndpointModels = useCallback(async (endpointUrl) => {
        const requestId = ++modelDiscoveryRequestRef.current;
        setModelsLoading(true);
        setModelDiscoveryError('');
        setEndpointModels([]);
        try {
            const payload = await requestJson('/api/v1/simulation/models/discover', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ endpoint_url: endpointUrl }),
            });
            const models = Array.isArray(payload?.models) ? payload.models : [];
            if (!models.length) throw new Error('The endpoint reported no models.');
            if (modelDiscoveryRequestRef.current !== requestId) return;
            setEndpointModels(models);
            setForm((current) => (
                current.endpointUrl === endpointUrl
                    ? { ...current, modelName: models.length === 1 ? models[0] : '' }
                    : current
            ));
        } catch (error) {
            if (modelDiscoveryRequestRef.current !== requestId) return;
            setModelDiscoveryError(`${error.message} Enter the model name manually.`);
        } finally {
            if (modelDiscoveryRequestRef.current === requestId) setModelsLoading(false);
        }
    }, []);

    useEffect(() => {
        if (form.endpointMode === 'deployment') return undefined;
        const endpointUrl = form.endpointUrl.trim();
        if (!endpointUrl) {
            resetModelDiscovery();
            return undefined;
        }
        try {
            const endpoint = new URL(endpointUrl);
            if (!['http:', 'https:'].includes(endpoint.protocol)) return undefined;
        } catch {
            return undefined;
        }
        const timeout = window.setTimeout(() => {
            void discoverEndpointModels(endpointUrl);
        }, 500);
        return () => window.clearTimeout(timeout);
    }, [discoverEndpointModels, form.endpointMode, form.endpointUrl, resetModelDiscovery]);

    const updateExternalEndpoint = (value) => {
        resetModelDiscovery();
        setForm((current) => ({
            ...current,
            endpointUrl: value,
            modelName: '',
        }));
    };

    const loadEndpointClusters = async () => {
        setEndpointClustersLoading(true);
        setEndpointDeploymentError('');
        try {
            const payload = await requestJson('/api/cluster/clusters');
            const clusters = (payload?.items || []).filter((cluster) => cluster.ready);
            setEndpointClusters(clusters);
            if (!clusters.length) {
                setEndpointDeploymentError('No ready clusters are available.');
                return;
            }
            const firstCluster = clusters[0];
            setForm((current) => ({ ...current, endpointClusterId: firstCluster.id }));
            void loadEndpointDeployments(firstCluster.id);
        } catch (error) {
            setEndpointClusters([]);
            setEndpointDeploymentError(`Unable to load clusters: ${error.message}`);
        } finally {
            setEndpointClustersLoading(false);
        }
    };

    const connectDeployment = async (deployment) => {
        setEndpointDeploymentError('');
        if (!deployment) {
            resetModelDiscovery();
            setForm((current) => ({
                ...current,
                endpointDeployment: '',
                endpointUrl: '',
                modelName: '',
            }));
            return;
        }
        const deploymentKey = deployment.execution_id;
        resetModelDiscovery();
        setConnectingDeployment(true);
        try {
            // The deployment's in-cluster Service URL is already known from the
            // deployment list (see getDeploymentExecutions below) — simulation no
            // longer opens a host-side kubectl port-forward for this, since a
            // port-forward to a Service pins its whole tunnel to one backing pod
            // and defeats load-balanced traffic generation. The backend re-resolves
            // and pins this to the deployment's namespace when the task runs.
            if (!deployment.endpoint) {
                throw new Error('This deployment does not expose an in-cluster endpoint yet.');
            }
            const modelName = deployment.model || deployment.model_name || '';
            setForm((current) => ({
                ...current,
                endpointDeployment: deploymentKey,
                endpointUrl: deployment.endpoint,
                modelName,
            }));
            if (modelName) {
                setEndpointModels([modelName]);
            }
        } catch (error) {
            resetModelDiscovery();
            setForm((current) => ({
                ...current,
                endpointDeployment: '',
                endpointUrl: '',
                modelName: '',
            }));
            setEndpointDeploymentError(`Unable to connect to the deployment: ${error.message}`);
        } finally {
            setConnectingDeployment(false);
        }
    };

    const connectDeploymentEndpoint = (deploymentKey) => {
        setEndpointDeploymentError('');
        const deployment = endpointDeployments.find((candidate) => candidate.execution_id === deploymentKey);
        void connectDeployment(deployment);
    };

    const loadEndpointDeployments = async (clusterId) => {
        if (!clusterId) {
            setEndpointDeployments([]);
            return;
        }
        setEndpointDeploymentsLoading(true);
        setEndpointDeploymentError('');
        try {
            const deployments = (await getDeploymentExecutions({ status: 'ready', clusterId })).filter(
                (deployment) => deployment.execution_id && deployment.endpoint,
            );
            setEndpointDeployments(deployments);
            resetModelDiscovery();
            if (!deployments.length) {
                setForm((current) => ({
                    ...current,
                    endpointDeployment: '',
                    endpointUrl: '',
                    modelName: '',
                }));
                setEndpointDeploymentError('No ready deployments were found for this cluster.');
                return;
            }
            void connectDeployment(deployments[0]);
        } catch (error) {
            setEndpointDeployments([]);
            setEndpointDeploymentError(`Unable to load deployments: ${error.message}`);
        } finally {
            setEndpointDeploymentsLoading(false);
        }
    };

    const loadTasks = useCallback(async ({ quiet = false } = {}) => {
        if (!quiet) setListLoading(true);
        try {
            const query = new URLSearchParams({
                limit: String(pageSize),
                offset: String(page * pageSize),
            });
            if (statusFilter) query.set('status', statusFilter);
            if (search) query.set('search', search);
            if (advancedFilters.backend) query.set('backend', advancedFilters.backend);
            if (advancedFilters.model) query.set('model', advancedFilters.model);
            if (advancedFilters.dataset) query.set('dataset', advancedFilters.dataset);
            if (advancedFilters.traceFormat) query.set('trace_format', advancedFilters.traceFormat);
            if (advancedFilters.endpoint.trim()) query.set('endpoint', advancedFilters.endpoint.trim());
            if (advancedFilters.createdAfter) query.set('created_after', `${advancedFilters.createdAfter}T00:00:00.000Z`);
            if (advancedFilters.createdBefore) query.set('created_before', `${advancedFilters.createdBefore}T23:59:59.999Z`);
            const payload = await requestJson(`/api/v1/simulation/tasks?${query.toString()}`);
            const nextTasks = arrayFrom(payload, ['tasks', 'items', 'data']);
            setTasks(nextTasks);
            const nextTotal = Number(payload?.total ?? nextTasks.length);
            setTotal(nextTotal);
            if (page > 0 && nextTasks.length === 0 && nextTotal > 0) {
                setPage(Math.max(0, Math.ceil(nextTotal / pageSize) - 1));
            }
            setCounts({
                queued: Number(payload?.counts?.queued ?? nextTasks.filter((item) => item.status === 'queued').length),
                running: Number(payload?.counts?.running ?? nextTasks.filter((item) => item.status === 'running').length),
                completed: Number(payload?.counts?.completed ?? nextTasks.filter((item) => item.status === 'completed').length),
                failed: Number(payload?.counts?.failed ?? nextTasks.filter((item) => item.status === 'failed').length),
                cancelled: Number(payload?.counts?.cancelled ?? nextTasks.filter((item) => ['cancelled', 'canceled', 'stopped'].includes(item.status)).length),
            });
            setFacets(payload?.facets || {
                backends: [], models: [], datasets: [], trace_formats: [], endpoints: [],
            });
        } catch (error) {
            setActionError(`Unable to load simulation tasks: ${error.message}`);
        } finally {
            if (!quiet) setListLoading(false);
        }
    }, [advancedFilters, page, pageSize, search, statusFilter]);

    const loadTaskDetails = useCallback(async (id, { quiet = false, select = true, open = false } = {}) => {
        if (!id) return;
        if (select) selectedTaskIdRef.current = id;
        if (open) setIsTaskDetailOpen(true);
        if (!quiet) setActionError('');
        try {
            const payload = await requestJson(`/api/v1/simulation/tasks/${encodeURIComponent(id)}`);
            if (selectedTaskIdRef.current !== id) return;
            const detailedTask = unwrapTask(payload);
            setTask(detailedTask);
            setTasks((current) => current.map((item) => (
                (item.id || item.task_id) === id ? { ...item, ...detailedTask } : item
            )));
        } catch (error) {
            if (!quiet) setActionError(`Unable to load task details: ${error.message}`);
        }
    }, []);

    const openTaskDetails = (item) => {
        const id = item.id || item.task_id;
        selectedTaskIdRef.current = id;
        setDetailTab('summary');
        setTask(item);
        setIsTaskDetailOpen(true);
        void loadTaskDetails(id, { select: false });
    };

    const closeTaskDetails = () => {
        selectedTaskIdRef.current = null;
        closeResponseCodeIssues();
        setTask(null);
        setIsTaskDetailOpen(false);
    };

    const loadCatalogs = useCallback(async () => {
        setCatalogLoading(true);
        setCatalogError('');
        const results = await Promise.allSettled([
            requestJson('/api/v1/simulation/backends'),
            requestJson('/api/v1/simulation/scenarios'),
            requestJson('/api/v1/simulation/trace-datasets'),
        ]);
        const messages = [];
        if (results[0].status === 'fulfilled') {
            const items = arrayFrom(results[0].value, ['backends', 'items', 'data']);
            setBackends(items);
            setForm((current) => ({
                ...current,
                backend: items.some((item) => (
                    (item.name || item.id || item.value) === current.backend
                ))
                    ? current.backend
                    : items.some((item) => (
                        (item.name || item.id || item.value) === 'aiperf'
                    ))
                        ? 'aiperf'
                        : (items[0]?.name || items[0]?.id || items[0]?.value || ''),
                scenario: current.scenario || 'chat',
            }));
        } else {
            messages.push(`Backends: ${results[0].reason.message}`);
        }
        if (results[1].status === 'fulfilled') {
            setScenarios(scenarioOptions(results[1].value));
        } else {
            setScenarios(FALLBACK_SCENARIOS);
            messages.push(`Scenarios: ${results[1].reason.message}`);
        }
        if (results[2].status === 'fulfilled') {
            setDatasets(arrayFrom(results[2].value, ['datasets', 'items', 'data']));
        } else {
            messages.push(`Trace datasets: ${results[2].reason.message}`);
        }
        setCatalogError(messages.join(' · '));
        setCatalogLoading(false);
    }, []);

    useEffect(() => {
        loadCatalogs();
    }, [loadCatalogs]);

    useEffect(() => {
        void loadEndpointClusters();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        const timeout = window.setTimeout(() => {
            setPage(0);
            setSearch(searchInput.trim());
        }, 250);
        return () => window.clearTimeout(timeout);
    }, [searchInput]);

    useEffect(() => {
        loadTasks();
    }, [loadTasks]);

    const taskId = task?.id || task?.task_id;
    const taskStatus = String(task?.status || '').toLowerCase();
    const taskStartedAt = task?.started_at;
    const taskLogs = Array.isArray(task?.logs) ? task.logs : [];
    const [durationClockMs, setDurationClockMs] = useState(Date.now);
    const hasActiveTasks = counts.queued > 0 || counts.running > 0
        || tasks.some((item) => RUNNING_STATUSES.has(String(item.status || '').toLowerCase()));

    useEffect(() => {
        if (!taskStartedAt || !RUNNING_STATUSES.has(taskStatus)) return undefined;
        setDurationClockMs(Date.now());
        const interval = window.setInterval(() => setDurationClockMs(Date.now()), 1000);
        return () => window.clearInterval(interval);
    }, [taskStartedAt, taskStatus]);

    useEffect(() => {
        if (taskStatus !== 'running' || detailTab !== 'errors' || !taskLogs.length) return undefined;
        const frame = window.requestAnimationFrame(() => {
            if (taskLogRef.current) {
                taskLogRef.current.scrollTop = taskLogRef.current.scrollHeight;
            }
        });
        return () => window.cancelAnimationFrame(frame);
    }, [detailTab, taskLogs, taskStatus]);

    const openResponseCodeIssues = async (statusCode, page = 0) => {
        if (!taskId) return;
        setSelectedResponseCode(statusCode);
        setResponseCodeIssuePage(page);
        setResponseCodeIssues([]);
        if (page === 0) setResponseCodeIssueTotal(0);
        setResponseCodeIssuesError('');
        setResponseCodeIssuesLoading(true);
        try {
            const encodedCode = statusCode === null ? 'unknown' : String(statusCode);
            const offset = page * RESPONSE_CODE_ISSUE_PAGE_SIZE;
            const payload = await requestJson(
                `/api/v1/simulation/tasks/${encodeURIComponent(taskId)}/response-code-issues?status_code=${encodeURIComponent(encodedCode)}&offset=${offset}&limit=${RESPONSE_CODE_ISSUE_PAGE_SIZE}`
            );
            setResponseCodeIssues(Array.isArray(payload?.issues) ? payload.issues : []);
            setResponseCodeIssueTotal(Number(payload?.total ?? 0));
        } catch (error) {
            setResponseCodeIssuesError(`Unable to load request issues: ${error.message}`);
        } finally {
            setResponseCodeIssuesLoading(false);
        }
    };

    const closeResponseCodeIssues = () => {
        setSelectedResponseCode(undefined);
        setResponseCodeIssues([]);
        setResponseCodeIssueTotal(0);
        setResponseCodeIssuePage(0);
        setResponseCodeIssuesError('');
    };

    useEffect(() => {
        if (taskStatus === 'running' && ['latency', 'throughput'].includes(detailTab)) {
            setDetailTab('summary');
        }
    }, [detailTab, taskStatus]);

    useEffect(() => {
        if (!hasActiveTasks && !RUNNING_STATUSES.has(taskStatus)) return undefined;
        let active = true;
        let timeout;
        const poll = async () => {
            if (!active) return;
            await loadTasks({ quiet: true });
            if (taskId) await loadTaskDetails(taskId, { quiet: true, select: false });
            if (active) timeout = window.setTimeout(poll, 1000);
        };
        void poll();
        return () => {
            active = false;
            if (timeout) window.clearTimeout(timeout);
        };
    }, [hasActiveTasks, loadTaskDetails, loadTasks, taskId, taskStatus]);

    const selectedDataset = useMemo(
        () => datasets.find((item) => (item.name || item.id || item.value) === form.dataset),
        [datasets, form.dataset]
    );
    const selectedBackend = useMemo(
        () => backends.find((item) => (item.name || item.id || item.value) === form.backend),
        [backends, form.backend]
    );
    const selectedEndpointDeployment = useMemo(
        () => endpointDeployments.find((deployment) => deployment.execution_id === form.endpointDeployment),
        [endpointDeployments, form.endpointDeployment]
    );
    const incompatibleDeploymentGuideError = (
        form.endpointMode === 'deployment'
        && selectedEndpointDeployment?.guide
        && (selectedBackend?.capabilities?.incompatible_deployment_guides || []).includes(selectedEndpointDeployment.guide)
    )
        ? `${selectedBackend?.display_name || displayName(form.backend)} does not support the "${selectedEndpointDeployment.guide}" deployment guide. Choose a different backend or target a different deployment.`
        : '';
    const traceFormatCapabilities = (
        selectedBackend?.capabilities?.trace_format_capabilities?.[form.traceFormat] || {}
    );
    const supportsTraceRange = traceFormatCapabilities.supports_trace_range
        ?? selectedBackend?.capabilities?.supports_trace_range === true;
    const traceRangeMode = traceFormatCapabilities.trace_range_mode
        ?? (supportsTraceRange ? 'start_end' : 'none');
    const usesDurationRange = traceRangeMode === 'duration';
    const scaleFactorTraceFormats = selectedBackend?.capabilities?.scale_factor_trace_formats || [];
    const supportsScaleFactor = traceFormatCapabilities.supports_scale_factor
        ?? scaleFactorTraceFormats.includes(form.traceFormat);
    const isPublicDataset = selectedDataset?.source_type === 'external_dataset';
    const aiperfAdvancedOptions = (
        selectedBackend?.capabilities?.advanced_options || []
    ).filter((option) => (
        !Array.isArray(option.trace_formats) || option.trace_formats.includes(form.traceFormat)
    ));
    const availableScenarios = useMemo(() => {
        const supported = new Set((selectedBackend?.scenarios || []).map((scenario) => (
            scenario.name || scenario.value || scenario.id
        )));
        return supported.size ? scenarios.filter((scenario) => supported.has(scenario.value)) : scenarios;
    }, [scenarios, selectedBackend]);
    const compatibleDatasets = useMemo(() => datasets.filter((dataset) => {
        const supportedBackends = dataset.supported_backends;
        return dataset.scenario === form.scenario
            && (!Array.isArray(supportedBackends) || supportedBackends.includes(form.backend));
    }), [datasets, form.backend, form.scenario]);
    const timelinePoints = useMemo(() => (timeline?.bins || []).map((bin) => ({
        ...bin,
        time_seconds: (bin.start_seconds + bin.end_seconds) / 2,
    })), [timeline]);
    const timelineChartPoints = useMemo(() => (
        usesDurationRange
            ? timelinePoints.slice(0, timelineSelection.endIndex + 1)
            : timelinePoints
    ), [timelinePoints, timelineSelection.endIndex, usesDurationRange]);
    const timelineChartEnd = usesDurationRange && Number(form.traceEndSeconds) > 0
        ? Number(form.traceEndSeconds)
        : null;
    const selectedTimelineRequests = useMemo(() => (
        timelinePoints
            .slice(timelineSelection.startIndex, timelineSelection.endIndex + 1)
            .reduce((totalRequests, point) => totalRequests + point.request_count, 0)
    ), [timelinePoints, timelineSelection]);

    useEffect(() => {
        let active = true;
        if (!form.dataset || selectedDataset?.downloaded !== true || isPublicDataset) {
            setTimeline(null);
            setTimelineError('');
            setTimelineLoading(false);
            return () => {
                active = false;
            };
        }
        const datasetName = form.dataset;
        setTimeline(null);
        setTimelineError('');
        setTimelineLoading(true);
        requestJson(`/api/v1/simulation/trace-datasets/${encodeURIComponent(datasetName)}/timeline?bins=800`)
            .then((payload) => {
                if (!active) return;
                const bins = Array.isArray(payload?.bins) ? payload.bins : [];
                if (!bins.length || !(Number(payload.duration_seconds) > 0)) {
                    throw new Error('The dataset timeline is empty.');
                }
                const duration = Number(payload.duration_seconds);
                setTimeline(payload);
                setTimelineSelection({ startIndex: 0, endIndex: bins.length - 1 });
                setForm((current) => {
                    if (current.dataset !== datasetName) return current;
                    const scale = Number(current.scaleFactor);
                    const effectiveScale = supportsScaleFactor && Number.isFinite(scale) && scale > 0
                        ? scale : 1;
                    return {
                        ...current,
                        scaleFactor: supportsScaleFactor ? current.scaleFactor : '1',
                        traceStartSeconds: '0',
                        traceEndSeconds: supportsTraceRange ? String(duration) : '',
                        durationSeconds: supportsTraceRange
                            ? String(Math.max(1, Math.ceil(duration / effectiveScale)))
                            : current.durationSeconds,
                    };
                });
            })
            .catch((error) => {
                if (active) setTimelineError(`Unable to load dataset timeline: ${error.message}`);
            })
            .finally(() => {
                if (active) setTimelineLoading(false);
            });
        return () => {
            active = false;
        };
    }, [
        form.dataset,
        isPublicDataset,
        selectedDataset?.downloaded,
        supportsScaleFactor,
        supportsTraceRange,
    ]);

    const updateTimelineSelection = ({ startIndex, endIndex }) => {
        if (
            !supportsTraceRange
            ||
            !timelinePoints.length
            || !Number.isInteger(startIndex)
            || !Number.isInteger(endIndex)
        ) return;
        const effectiveStartIndex = usesDurationRange ? 0 : startIndex;
        const start = usesDurationRange ? 0 : timelinePoints[effectiveStartIndex].start_seconds;
        const end = timelinePoints[endIndex].end_seconds;
        const scale = Number(form.scaleFactor);
        setTimelineSelection({ startIndex: effectiveStartIndex, endIndex });
        setForm((current) => ({
            ...current,
            traceStartSeconds: String(start),
            traceEndSeconds: String(end),
            durationSeconds: String(Math.max(1, Math.ceil((end - start) / scale))),
        }));
    };

    const updateScaleFactor = (value) => {
        if (!supportsScaleFactor) return;
        const scale = Number(value);
        setForm((current) => {
            const start = Number(current.traceStartSeconds);
            const end = Number(current.traceEndSeconds);
            return {
                ...current,
                scaleFactor: value,
                durationSeconds: Number.isFinite(scale) && scale > 0 && end > start
                    ? String(Math.max(1, Math.ceil((end - start) / scale)))
                    : current.durationSeconds,
            };
        });
    };

    const updateDuration = (value) => {
        if (!supportsTraceRange) {
            update('durationSeconds', value);
            return;
        }
        const requestedDuration = Number(value);
        const scale = Number(form.scaleFactor);
        const start = Number(form.traceStartSeconds);
        if (
            !timelinePoints.length
            || !Number.isFinite(requestedDuration)
            || requestedDuration < 1
            || !Number.isFinite(scale)
            || scale <= 0
            || !Number.isFinite(start)
        ) {
            update('durationSeconds', value);
            return;
        }
        const maximumEnd = Number(timeline.duration_seconds);
        const end = Math.min(maximumEnd, start + requestedDuration * scale);
        const endIndex = timelinePoints.findIndex((point) => point.end_seconds >= end);
        const boundedEndIndex = endIndex < 0 ? timelinePoints.length - 1 : endIndex;
        setTimelineSelection((current) => ({
            startIndex: current.startIndex,
            endIndex: Math.max(current.startIndex, boundedEndIndex),
        }));
        setForm((current) => ({
            ...current,
            traceEndSeconds: String(end),
            durationSeconds: String(Math.max(1, Math.ceil((end - start) / scale))),
        }));
    };

    const chooseDataset = (value) => {
        setDatasetDownloadError('');
        setTimeline(null);
        setTimelineError('');
        const dataset = datasets.find((item) => (item.name || item.id || item.value) === value);
        setForm((current) => ({
            ...current,
            dataset: value,
            tracePath: dataset?.downloaded ? (dataset.path || dataset.file_path || '') : '',
            traceFormat: dataset?.trace_format || dataset?.format || current.traceFormat,
            scaleFactor: (
                selectedBackend?.capabilities?.scale_factor_trace_formats || []
            ).includes(dataset?.trace_format || dataset?.format) ? current.scaleFactor : '1',
            traceStartSeconds: '0',
            traceEndSeconds: '',
        }));
    };

    const chooseScenario = (value) => {
        setDatasetDownloadError('');
        setForm((current) => ({
            ...current,
            scenario: value,
            dataset: '',
            tracePath: '',
            traceFormat: '',
            scaleFactor: '1',
            traceStartSeconds: '0',
            traceEndSeconds: '',
        }));
    };

    const chooseBackend = (value) => {
        setDatasetDownloadError('');
        setTimeline(null);
        setTimelineError('');
        const backend = backends.find((item) => (
            (item.name || item.id || item.value) === value
        ));
        const supportedScenarios = (backend?.scenarios || []).map((scenario) => (
            scenario.name || scenario.value || scenario.id
        ));
        setForm((current) => ({
            ...current,
            backend: value,
            scenario: supportedScenarios.includes(current.scenario)
                ? current.scenario
                : supportedScenarios[0] || current.scenario,
            dataset: '',
            tracePath: '',
            traceFormat: '',
            scaleFactor: '1',
            traceStartSeconds: '0',
            traceEndSeconds: '',
        }));
    };

    const downloadDataset = async () => {
        if (!form.dataset) {
            setErrors(['Choose a trace dataset before downloading it.']);
            return;
        }
        setDownloading(true);
        setDatasetDownloadError('');
        try {
            const payload = await requestJson('/api/v1/simulation/trace-datasets/download', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ dataset: form.dataset, force: selectedDataset?.downloaded === true }),
            });
            const result = payload?.dataset || payload?.data || payload;
            setForm((current) => ({
                ...current,
                tracePath: result.path || result.trace_path || current.tracePath,
                traceFormat: result.trace_format || result.format || current.traceFormat,
            }));
            await loadCatalogs();
        } catch (error) {
            setDatasetDownloadError(`Dataset download failed: ${error.message}`);
        } finally {
            setDownloading(false);
        }
    };

    const downloadArtifact = async (artifact) => {
        if (!taskId || !artifact?.kind) return;
        setDownloadingArtifact(artifact.kind);
        setArtifactDownloadError('');
        try {
            await downloadFile(
                `/api/v1/simulation/tasks/${encodeURIComponent(taskId)}/artifacts/${encodeURIComponent(artifact.kind)}`,
                {
                    token: localStorage.getItem('prism_github_access_token'),
                    fallbackName: artifact.name || artifact.kind,
                },
            );
        } catch (error) {
            setArtifactDownloadError(error.message);
        } finally {
            setDownloadingArtifact('');
        }
    };

    const validationErrorsForStep = (step) => {
        const next = [];
        if (step === 0) {
            if (!form.backend) next.push('Choose a simulation backend.');
            if (selectedBackend?.available === false) next.push('The selected backend is unavailable.');
            if (!form.endpointUrl.trim()) {
                next.push(form.endpointMode === 'deployment'
                    ? 'Select a cluster deployment and establish its endpoint.'
                    : 'Endpoint URL is required.');
            }
            else {
                try {
                    const endpoint = new URL(form.endpointUrl);
                    if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error();
                } catch {
                    next.push('Endpoint URL must be a valid HTTP or HTTPS URL.');
                }
            }
            if (!form.modelName.trim()) next.push('Model name is required.');
            if (incompatibleDeploymentGuideError) next.push(incompatibleDeploymentGuideError);
            if (form.backend === 'aiperf') {
                aiperfAdvancedOptions.forEach((option) => {
                    const value = form[AIPERF_OPTION_FORM_KEYS[option.name]];
                    if (value === '') return;
                    const numericValue = Number(value);
                    if (!Number.isFinite(numericValue)) {
                        next.push(`${option.label} must be a number.`);
                    } else if (option.minimum !== undefined && numericValue < option.minimum) {
                        next.push(`${option.label} must be at least ${option.minimum}.`);
                    } else if (option.maximum !== undefined && numericValue > option.maximum) {
                        next.push(`${option.label} must be at most ${option.maximum}.`);
                    }
                });
            }
        }
        if (step === 1) {
            if (!form.scenario) next.push('Choose a Chat, Tool & API Use, or Code Generation scenario.');
            if (!form.dataset) next.push('Choose a trace dataset.');
            if (form.dataset && selectedDataset?.downloaded !== true) {
                next.push('Download the selected dataset before continuing.');
            } else if (!form.tracePath) {
                next.push('The downloaded dataset path is unavailable.');
            }
            if (!isPublicDataset) {
                if (timelineLoading) next.push('Wait for the dataset timeline to finish loading.');
                else if (timelineError) next.push(timelineError);
                else if (!timeline) next.push('The dataset timeline is unavailable.');
                if (supportsTraceRange && !(Number(form.traceEndSeconds) > Number(form.traceStartSeconds))) {
                    next.push('Select a non-empty replay interval on the workload timeline.');
                }
            }
            if (!(Number(form.scaleFactor) > 0)) next.push('Scale factor must be greater than zero.');
            if (!(Number(form.durationSeconds) >= 1)) next.push('Duration must be at least one second.');
            if (!supportsScaleFactor && Number(form.scaleFactor) !== 1) {
                next.push(`${selectedBackend?.display_name || displayName(form.backend)} does not support a scale factor for this trace format.`);
            }
        }
        if (step === 2) {
            if (!(Number(form.traceTimeoutSeconds) >= 1)) next.push('Trace timeout must be at least one second.');
            [
                ['TTFT SLO', form.ttftSlo],
                ['TPOT SLO', form.tpotSlo],
            ].forEach(([label, value]) => {
                if (value !== '' && (!Number.isFinite(Number(value)) || Number(value) < 0)) {
                    next.push(`${label} must be a non-negative number.`);
                }
            });
            if (form.errorRateSlo !== '') {
                const errorRateSlo = Number(form.errorRateSlo);
                if (!Number.isFinite(errorRateSlo) || errorRateSlo < 0 || errorRateSlo > 100) {
                    next.push('Error Rate SLO must be a percentage from 0 to 100.');
                }
            }
        }
        if (step === 3 && !form.runName.trim()) next.push('Task name is required.');
        return next;
    };

    const validateStep = (step) => {
        const next = validationErrorsForStep(step);
        setErrors(next);
        return next.length === 0;
    };

    const validate = () => {
        const next = TASK_WIZARD_STEPS.flatMap((_, step) => validationErrorsForStep(step));
        setErrors(next);
        return next.length === 0;
    };

    const generateTaskIdentity = () => {
        const model = form.modelName.trim().split('/').filter(Boolean).pop() || 'model';
        const scenario = scenarioDisplayName(form.scenario);
        const dataset = selectedDataset?.display_name || displayName(form.dataset);
        const endpoint = form.endpointUrl.trim();
        const sla = [
            form.ttftSlo !== '' ? `TTFT SLO ${form.ttftSlo} ms` : '',
            form.tpotSlo !== '' ? `TPOT SLO ${form.tpotSlo} ms` : '',
            form.errorRateSlo !== '' ? `Error Rate SLO ${form.errorRateSlo}%` : '',
        ].filter(Boolean);
        return {
            runName: `${model} · ${scenario} · ${dataset} · ${taskNameSuffix}`,
            description: [
                `Replay the ${dataset} trace for the ${scenario} scenario against ${model} at ${endpoint}.`,
                form.endpointMode === 'deployment'
                    ? `The endpoint is the selected cluster deployment ${form.endpointDeployment}.`
                    : 'The endpoint is external.',
                supportsTraceRange
                    ? `Replay source seconds ${Math.round(Number(form.traceStartSeconds))}–${Math.round(Number(form.traceEndSeconds))} with ${displayName(form.backend)} for ${form.durationSeconds}s at ${form.scaleFactor}x scale.`
                    : `Replay with ${displayName(form.backend)} for ${form.durationSeconds}s at ${form.scaleFactor}x scale.`,
                sla.length ? `${sla.join(' and ')}.` : '',
            ].filter(Boolean).join(' '),
        };
    };

    const advanceWizard = () => {
        if (!validateStep(wizardStep)) return;
        if (wizardStep === 2) {
            setForm((current) => ({ ...current, ...generateTaskIdentity() }));
        }
        setErrors([]);
        setWizardStep((current) => Math.min(current + 1, TASK_WIZARD_STEPS.length - 1));
    };

    const startTask = async () => {
        if (!validate()) return;
        setSubmitting(true);
        setActionError('');
        const backendOptions = {};
        if (form.backend === 'trace-replayer') {
            [
                ['num_producer', form.numProducer],
                ['channel_capacity', form.channelCapacity],
                ['threads', form.threads],
                ['early_stop_error_threshold', form.earlyStopErrorThreshold],
            ].forEach(([key, value]) => {
                if (value !== '') backendOptions[key] = Number(value);
            });
        } else {
            aiperfAdvancedOptions.forEach((option) => {
                const value = form[AIPERF_OPTION_FORM_KEYS[option.name]];
                if (value !== '') backendOptions[option.name] = Number(value);
            });
        }
        if (form.ttftSlo !== '') backendOptions.ttft_slo = Number(form.ttftSlo) / 1000;
        if (form.tpotSlo !== '') backendOptions.tpot_slo = Number(form.tpotSlo) / 1000;
        if (form.errorRateSlo !== '') backendOptions.error_rate_slo = Number(form.errorRateSlo);
        const endpointDeploymentExecutionId = form.endpointMode === 'deployment' ? (form.endpointDeployment || '') : '';
        const endpointCluster = endpointClusters.find((cluster) => cluster.id === form.endpointClusterId);
        const endpointDeployment = endpointDeployments.find(
            (deployment) => deployment.execution_id === form.endpointDeployment,
        );
        const body = {
            name: form.runName.trim() || `${scenarioDisplayName(form.scenario)} simulation`,
            description: form.description.trim()
                || `${scenarioDisplayName(form.scenario)} scenario using ${form.dataset}. Scenario is a label; dataset selected independently.`,
            scenario: form.scenario,
            backend: form.backend,
            endpoint_mode: form.endpointMode,
            endpoint_namespace: null,
            endpoint_service: null,
            endpoint_deployment_execution_id: endpointDeploymentExecutionId || null,
            endpoint_cluster_id: form.endpointMode === 'deployment' ? (form.endpointClusterId || null) : null,
            endpoint_cluster_name: form.endpointMode === 'deployment' ? (endpointCluster?.name || null) : null,
            endpoint_deployment_name: form.endpointMode === 'deployment' ? (endpointDeployment?.name || null) : null,
            endpoint_url: form.endpointUrl.trim(),
            model_name: form.modelName.trim(),
            trace_dataset: form.dataset,
            trace_path: form.tracePath,
            duration_seconds: Number(form.durationSeconds),
            scale_factor: supportsScaleFactor ? Number(form.scaleFactor) : 1,
            trace_start_seconds: supportsTraceRange ? Number(form.traceStartSeconds) : 0,
            trace_end_seconds: supportsTraceRange ? Number(form.traceEndSeconds) : null,
            trace_timeout_seconds: Number(form.traceTimeoutSeconds),
            fixed_schedule: true,
            stream: true,
            backend_options: backendOptions,
        };
        try {
            const payload = await requestJson('/api/v1/simulation/tasks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const nextTask = unwrapTask(payload);
            const nextId = payload?.task_id || nextTask?.id || nextTask?.task_id;
            const createdTask = { ...nextTask, id: nextTask?.id || nextId, status: nextTask?.status || payload?.status || 'queued' };
            selectedTaskIdRef.current = nextId;
            setTask(createdTask);
            setDetailTab('summary');
            setIsTaskDetailOpen(true);
            setTasks((current) => [createdTask, ...current.filter((item) => (item.id || item.task_id) !== nextId)]);
            setIsNewTaskOpen(false);
            setErrors([]);
            if (nextId) {
                await loadTaskDetails(nextId, { quiet: true });
            }
            await loadTasks({ quiet: true });
        } catch (error) {
            setActionError(`Unable to start simulation: ${error.message}`);
        } finally {
            setSubmitting(false);
        }
    };

    const stopTask = async (item) => {
        const id = item?.id || item?.task_id;
        if (!id) return;
        setStopping(true);
        setStoppingTaskId(id);
        setActionError('');
        try {
            const payload = await requestJson(`/api/v1/simulation/tasks/${encodeURIComponent(id)}/stop`, {
                method: 'POST',
            });
            if (taskId === id) {
                setTask((current) => ({ ...current, status: payload?.status || 'cancelling', progress_message: 'Cancellation requested' }));
            }
            setTasks((current) => current.map((item) => (
                (item.id || item.task_id) === id
                    ? { ...item, status: payload?.status || 'cancelling', progress_message: 'Cancellation requested' }
                    : item
            )));
        } catch (error) {
            setActionError(`Unable to stop simulation: ${error.message}`);
        } finally {
            setStopping(false);
            setStoppingTaskId('');
        }
    };

    const deleteSimulationTask = (item) => {
        const id = item?.id || item?.task_id;
        if (!id) return;
        const status = String(item.status || '').toLowerCase();
        if (RUNNING_STATUSES.has(status)) {
            setActionError('Stop the simulation task before deleting it.');
            return;
        }
        setDeleteError('');
        const reopenDetails = isTaskDetailOpen && taskId === id;
        setReturnToTaskDetails(reopenDetails);
        if (reopenDetails) setIsTaskDetailOpen(false);
        setTaskPendingDelete(item);
    };

    const closeDeleteConfirmation = () => {
        setTaskPendingDelete(null);
        setDeleteError('');
        if (returnToTaskDetails && task) setIsTaskDetailOpen(true);
        setReturnToTaskDetails(false);
    };

    const confirmDeleteSimulationTask = async () => {
        const id = taskPendingDelete?.id || taskPendingDelete?.task_id;
        if (!id) return;
        setDeletingTaskId(id);
        setDeleteError('');
        try {
            await requestJson(`/api/v1/simulation/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
            setTasks((current) => current.filter((candidate) => (candidate.id || candidate.task_id) !== id));
            if (taskId === id) {
                selectedTaskIdRef.current = null;
                setTask(null);
                setIsTaskDetailOpen(false);
            }
            setTaskPendingDelete(null);
            setReturnToTaskDetails(false);
            await loadTasks({ quiet: true });
        } catch (error) {
            setDeleteError(`Unable to delete simulation task: ${error.message}`);
        } finally {
            setDeletingTaskId('');
        }
    };

    const rerunSimulationTask = async (item) => {
        const id = item?.id || item?.task_id;
        if (!id || RUNNING_STATUSES.has(String(item.status || '').toLowerCase())) return;
        setRerunningTaskId(id);
        setActionError('');
        try {
            // Legacy deployment tasks created before deployment identity was persisted
            // carry no deployment reference, so a rerun would replay their stale endpoint
            // URL. Fall back to the currently selected ready deployment so the backend can
            // re-resolve the latest port-forward URL.
            let rerunBody = null;
            if (String(item?.endpoint_mode || '').toLowerCase() === 'deployment'
                && !item?.endpoint_deployment_execution_id
                && !item?.endpoint_deployment_run_id
                && !item?.endpoint_deployment_case_id
                && form.endpointDeployment) {
                const cluster = endpointClusters.find((candidate) => candidate.id === form.endpointClusterId);
                const deployment = endpointDeployments.find(
                    (candidate) => candidate.execution_id === form.endpointDeployment,
                );
                rerunBody = {
                    endpoint_deployment_execution_id: form.endpointDeployment,
                    endpoint_cluster_id: form.endpointClusterId || null,
                    endpoint_cluster_name: cluster?.name || null,
                    endpoint_deployment_name: deployment?.name || null,
                };
            }
            const payload = await requestJson(`/api/v1/simulation/tasks/${encodeURIComponent(id)}/rerun`, {
                method: 'POST',
                headers: rerunBody ? { 'Content-Type': 'application/json' } : undefined,
                body: rerunBody ? JSON.stringify(rerunBody) : undefined,
            });
            const rerun = unwrapTask(payload);
            const rerunId = rerun?.id || payload?.task_id;
            const nextTask = { ...rerun, id: rerun?.id || rerunId, status: rerun?.status || 'queued' };
            selectedTaskIdRef.current = rerunId;
            setTask(nextTask);
            setDetailTab('summary');
            setIsTaskDetailOpen(true);
            setTasks((current) => [nextTask, ...current.filter((candidate) => (
                (candidate.id || candidate.task_id) !== rerunId
            ))]);
            await loadTasks({ quiet: true });
        } catch (error) {
            setActionError(`Unable to rerun simulation: ${error.message}`);
        } finally {
            setRerunningTaskId('');
        }
    };

    const resultPayload = task?.result || task?.results || task?.output || null;
    const result = Array.isArray(resultPayload) ? resultPayload[0] || null : resultPayload;
    const summary = result?.summary || task?.live_summary || task?.summary || {};
    const artifacts = result?.artifacts || task?.artifacts || [];
    const backendMetrics = result?.backend_metrics || result?.backendMetrics || {};
    const timing = result?.timing || summary?.timing || backendMetrics?.timing
        || findNamedSection(backendMetrics, /timing|schedule/i);
    const drift = result?.drift || summary?.drift || backendMetrics?.drift || backendMetrics?.schedule_drift
        || findNamedSection(backendMetrics, /drift/i);
    const progress = Math.max(0, Math.min(100, Number(task?.progress_percent ?? task?.progress ?? 0)));
    const totalRequests = numberAt(summary, ['total_requests', 'requests_total', 'request_count']);
    const successfulRequests = numberAt(summary, ['successful_requests', 'requests_success', 'success_count']);
    const failedRequests = numberAt(summary, ['failed_requests', 'requests_failed', 'error_count']);
    const requestRate = numberAt(summary, ['request_throughput.avg', 'throughput_rps', 'requests_per_second']);
    const tokenRate = numberAt(summary, ['output_token_throughput.avg', 'throughput_tps', 'tokens_per_second']);
    const inputTokenRate = numberAt(summary, ['input_throughput_tps', 'input_token_throughput.avg']);
    const totalTokenRate = numberAt(summary, ['total_throughput_tps', 'total_token_throughput.avg']);
    const effectiveConcurrency = numberAt(summary, ['effective_concurrency']);
    const totalInputTokens = numberAt(summary, ['total_input_tokens', 'input_tokens_total']);
    const totalOutputTokens = numberAt(summary, ['total_output_tokens', 'output_tokens_total']);
    const nonStreamingAiperf = taskBackend(task) === 'aiperf'
        && task?.simulation?.stream === false;
    const resultWarnings = Array.isArray(result?.warnings) ? [...result.warnings] : [];
    if (nonStreamingAiperf && !resultWarnings.some((warning) => warning.includes('non-streaming'))) {
        resultWarnings.push('TTFT and TPOT metrics are unavailable because this task used non-streaming responses. Enable Stream responses to collect them.');
    }
    const liveCompletionTotals = Array.isArray(summary?.completion_timeline)
        ? summary.completion_timeline.reduce((totals, point) => ({
            successful: totals.successful + Number(point.successful_requests || 0),
            failed: totals.failed + Number(point.failed_requests || 0),
        }), { successful: 0, failed: 0 })
        : null;
    const liveCompletedRequests = liveCompletionTotals
        ? liveCompletionTotals.successful + liveCompletionTotals.failed
        : 0;
    const displayedTotalRequests = totalRequests
        ?? (liveCompletedRequests > 0 ? liveCompletedRequests : null);
    const displayedFailedRequests = failedRequests
        ?? (liveCompletionTotals && liveCompletedRequests > 0 ? liveCompletionTotals.failed : null);
    const successRate = numberAt(summary, ['success_rate'])
        ?? (totalRequests !== null && totalRequests > 0 && successfulRequests !== null
            ? successfulRequests / totalRequests * 100
            : liveCompletedRequests > 0
                ? liveCompletionTotals.successful / liveCompletedRequests * 100
                : null);
    const errorRate = displayedTotalRequests > 0 && displayedFailedRequests !== null
        ? displayedFailedRequests / displayedTotalRequests * 100
        : successRate === null ? null : Math.max(0, 100 - successRate);
    const ttft = nonStreamingAiperf ? {} : summary?.ttft || summary?.time_to_first_token || {};
    const tpot = nonStreamingAiperf ? {} : summary?.tpot || summary?.inter_token_latency || {};
    const latencyDistribution = summary?.latency || summary?.request_latency || {};
    const driftDistribution = summary?.drift || summary?.schedule_drift
        || (drift && Object.values(drift)[0] && typeof Object.values(drift)[0] === 'object' ? Object.values(drift)[0] : drift)
        || {};
    const ttftMean = numberAt(ttft, ['mean_ms', 'avg_ms', 'mean', 'avg']);
    const tpotMean = numberAt(tpot, ['mean_ms', 'avg_ms', 'mean', 'avg']);
    const averageInputTokens = successfulRequests > 0 && totalInputTokens !== null ? totalInputTokens / successfulRequests : null;
    const averageOutputTokens = successfulRequests > 0 && totalOutputTokens !== null ? totalOutputTokens / successfulRequests : null;
    const totalTokens = totalInputTokens !== null || totalOutputTokens !== null
        ? (totalInputTokens || 0) + (totalOutputTokens || 0) : null;
    const backendVersion = result?.backend_version || task?.backend_version
        || backends.find((item) => (item.name || item.id || item.value) === taskBackend(task))?.version;
    const backendOptions = task?.simulation?.backend_options || task?.backend_options || {};
    const backendOptionEntries = Object.entries(backendOptions).filter(
        ([key]) => !['ttft_slo', 'tpot_slo', 'error_rate_slo'].includes(key)
    );
    const ttftSloSeconds = numberAt(backendOptions, ['ttft_slo']);
    const tpotSloSeconds = numberAt(backendOptions, ['tpot_slo']);
    const errorRateSlo = numberAt(backendOptions, ['error_rate_slo']);
    const ttftSloMs = ttftSloSeconds === null ? null : ttftSloSeconds * 1000;
    const tpotSloMs = tpotSloSeconds === null ? null : tpotSloSeconds * 1000;
    const ttftAccent = ttftMean === null || ttftSloMs === null
        ? 'text-slate-100'
        : ttftMean > ttftSloMs ? 'text-rose-300' : 'text-emerald-300';
    const tpotAccent = tpotMean === null || tpotSloMs === null
        ? 'text-slate-100'
        : tpotMean > tpotSloMs ? 'text-rose-300' : 'text-emerald-300';
    const errorRateAccent = errorRate === null
        ? 'text-slate-100'
        : errorRateSlo === null
            ? errorRate > 0 ? 'text-rose-300' : 'text-emerald-300'
            : errorRate > errorRateSlo ? 'text-rose-300' : 'text-emerald-300';
    const totalErrorsAccent = displayedFailedRequests === null
        ? 'text-slate-100'
        : displayedFailedRequests > 0 ? 'text-rose-300' : 'text-emerald-300';
    const trace = task?.prompt?.trace || {};
    const replayStartSeconds = numberAt(trace, ['start_seconds']) ?? 0;
    const configuredReplayEndSeconds = numberAt(trace, ['end_seconds']);
    const replayDurationSeconds = numberAt(task?.simulation || {}, ['duration_seconds']);
    const replayScaleFactor = numberAt(trace, ['synthesis_speedup_ratio'])
        ?? numberAt(task || {}, ['scale_factor'])
        ?? 1;
    const replayEndSeconds = configuredReplayEndSeconds
        ?? (replayDurationSeconds !== null
            ? replayStartSeconds + replayDurationSeconds * replayScaleFactor
            : null);
    const tokenizer = task?.prompt?.dataset?.tokenizer ?? task?.tokenizer;
    const statusForChip = taskStatusChip(taskStatus);
    const completionTimeline = useMemo(() => (
        Array.isArray(summary?.completion_timeline)
            ? summary.completion_timeline.map((point) => ({
                ...point,
                time_seconds: point.end_seconds,
            }))
            : []
    ), [summary?.completion_timeline]);
    const latencyTimeline = useMemo(() => (
        Array.isArray(summary?.latency_timeline)
            ? summary.latency_timeline.map((point) => ({
                ...point,
                time_seconds: point.end_seconds,
            }))
            : []
    ), [summary?.latency_timeline]);
    const ttftTimeline = useMemo(() => (
        Array.isArray(summary?.ttft_timeline)
            ? summary.ttft_timeline.map((point) => ({ ...point, time_seconds: point.end_seconds }))
            : []
    ), [summary?.ttft_timeline]);
    const tpotTimeline = useMemo(() => (
        Array.isArray(summary?.tpot_timeline)
            ? summary.tpot_timeline.map((point) => ({ ...point, time_seconds: point.end_seconds }))
            : []
    ), [summary?.tpot_timeline]);
    const ttftHeatmap = summary?.ttft_heatmap;
    const tpotHeatmap = summary?.tpot_heatmap;
    const throughputTimeline = useMemo(() => (
        Array.isArray(summary?.throughput_timeline)
            ? summary.throughput_timeline.map((point) => ({
                ...point,
                time_seconds: point.end_seconds,
            }))
            : []
    ), [summary?.throughput_timeline]);
    const goodputTimeline = useMemo(() => (
        Array.isArray(summary?.goodput_timeline)
            ? summary.goodput_timeline.map((point) => ({
                ...point,
                time_seconds: point.end_seconds,
            }))
            : []
    ), [summary?.goodput_timeline]);
    const errorTimeline = useMemo(() => (
        Array.isArray(summary?.error_timeline)
            ? summary.error_timeline.map((point) => ({
                ...point,
                time_seconds: point.end_seconds,
            }))
            : []
    ), [summary?.error_timeline]);
    const statusCodeBreakdown = Array.isArray(summary?.status_code_breakdown)
        ? summary.status_code_breakdown
        : [];

    const refreshAll = async () => {
        setActionError('');
        await Promise.all([
            loadCatalogs(),
            loadTasks(),
            taskId ? loadTaskDetails(taskId, { quiet: true }) : Promise.resolve(),
        ]);
    };

    const openNewTask = () => {
        setErrors([]);
        setActionError('');
        setDatasetDownloadError('');
        setWizardStep(0);
        setTaskNameSuffix(createShortId());
        setForm((current) => ({ ...current, runName: '', description: '' }));
        setIsNewTaskOpen(true);
    };

    const activeAdvancedFilterCount = Object.values(advancedFilters).filter((value) => value.trim()).length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const pageStart = total === 0 ? 0 : page * pageSize + 1;
    const pageEnd = Math.min(total, (page + 1) * pageSize);
    const advancedDateInvalid = Boolean(
        draftAdvancedFilters.createdAfter
        && draftAdvancedFilters.createdBefore
        && draftAdvancedFilters.createdAfter > draftAdvancedFilters.createdBefore
    );
    const openAdvancedFilters = () => {
        setDraftAdvancedFilters({ ...advancedFilters });
        setIsAdvancedOpen(true);
    };
    const clearAllFilters = () => {
        setPage(0);
        setStatusFilter('');
        setSearchInput('');
        setSearch('');
        setAdvancedFilters({ ...EMPTY_ADVANCED_FILTERS });
        setDraftAdvancedFilters({ ...EMPTY_ADVANCED_FILTERS });
    };

    return (
        <ModulePage className={embedded ? 'min-h-0' : undefined} contentClassName={`space-y-5 ${embedded ? 'py-0' : ''}`}>
                {!embedded && (
                    <ModuleHeader
                        icon={SimulationIcon}
                        title="Simulation"
                        description="Replay production traces against an OpenAI-compatible inference endpoint."
                        onToggleMobileNav={onToggleMobileNav}
                        actions={
                            <div className="flex items-center gap-2">
                                <Button variant="outline" size="icon" onClick={refreshAll} disabled={catalogLoading || listLoading} title="Refresh" aria-label="Refresh simulation data">
                                    <RefreshCw className={`h-4 w-4 ${catalogLoading || listLoading ? 'animate-spin' : ''}`} />
                                </Button>
                                <Button variant="sky" size="sm" onClick={openNewTask}>
                                    <Plus className="h-3.5 w-3.5" /> New Task
                                </Button>
                            </div>
                        }
                    />
                )}
                {embedded && (
                    <div className="flex justify-end gap-2">
                        <Button variant="outline" size="icon" onClick={refreshAll} disabled={catalogLoading || listLoading} title="Refresh" aria-label="Refresh simulation data">
                            <RefreshCw className={`h-4 w-4 ${catalogLoading || listLoading ? 'animate-spin' : ''}`} />
                        </Button>
                        <Button variant="sky" size="sm" onClick={openNewTask}>
                            <Plus className="h-3.5 w-3.5" /> New Task
                        </Button>
                    </div>
                )}
                {catalogError && (
                    <div role="status" className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                        <span>Some simulation catalogs could not be loaded. {catalogError}</span>
                    </div>
                )}
                {actionError && (
                    <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {actionError}
                    </div>
                )}

                <section aria-label="Simulation task summary" className="flex flex-col gap-3 rounded-xl border border-slate-900/80 bg-slate-900/40 px-3 py-2 lg:flex-row">
                    <button
                        type="button"
                        onClick={() => {
                            setPage(0);
                            setStatusFilter('');
                        }}
                        className={`flex min-w-44 items-center justify-between rounded-lg border px-4 py-2 text-left transition-all duration-300 ${
                            statusFilter === ''
                                ? 'border-cyan-500/40 bg-slate-900 shadow-[0_0_12px_rgba(6,182,212,0.12)]'
                                : 'border-slate-800/60 bg-slate-900/40 hover:border-slate-700/60 hover:bg-slate-800/40'
                        }`}
                    >
                        <div>
                            <div className="text-[10px] font-bold uppercase leading-none tracking-wider text-slate-400/90">Simulation Tasks</div>
                            <div className="mt-1.5 text-[9px] leading-none text-slate-500">All recorded runs</div>
                        </div>
                        <span className={`text-xl font-black ${statusFilter === '' ? 'text-cyan-400' : 'text-slate-300'}`}>{formatNumber(total)}</span>
                    </button>

                    <div className="flex min-w-0 flex-1 flex-col justify-between rounded-xl border border-slate-900/80 bg-slate-900/40 px-3 py-2">
                        <div className="pb-2 pt-0.5 text-[10px] font-bold uppercase leading-none tracking-wider text-slate-400/90">
                            Simulation Pipeline — Task Status Tracking
                        </div>
                        <div className="flex items-center justify-between gap-1 rounded-lg border border-slate-900/60 p-1 select-none">
                            {[
                                {
                                    key: 'completed', label: 'Completed', value: counts.completed,
                                    active: '-translate-y-0.5 border-emerald-500/35 bg-emerald-500/5 shadow-[0_0_12px_rgba(16,185,129,0.08)]',
                                    bar: 'bg-emerald-500/55', number: 'text-emerald-400',
                                },
                                {
                                    key: 'running', label: 'Running', value: counts.running,
                                    active: '-translate-y-0.5 border-blue-500/35 bg-blue-500/5 shadow-[0_0_12px_rgba(59,130,246,0.08)]',
                                    bar: 'bg-blue-500/55', number: 'text-blue-400',
                                },
                                {
                                    key: 'queued', label: 'Queued', value: counts.queued,
                                    active: '-translate-y-0.5 border-amber-500/35 bg-amber-500/5 shadow-[0_0_12px_rgba(245,158,11,0.08)]',
                                    bar: 'bg-amber-500/55', number: 'text-amber-400',
                                },
                            ].map((stage, index) => (
                                <React.Fragment key={stage.key}>
                                    {index > 0 && <ArrowRight className="h-3 w-3 shrink-0 text-slate-800" />}
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setPage(0);
                                            setStatusFilter(statusFilter === stage.key ? '' : stage.key);
                                        }}
                                        className={`relative flex flex-1 items-center overflow-hidden rounded-md border py-1 pl-3 pr-2 transition-all duration-300 ${
                                            statusFilter === stage.key
                                                ? stage.active
                                                : 'border-transparent bg-slate-900/25 hover:-translate-y-0.5 hover:border-slate-800/60 hover:bg-slate-900/40'
                                        }`}
                                    >
                                        <span className={`absolute bottom-1 left-0 top-1 w-0.5 rounded-r ${stage.bar}`} />
                                        <span className="flex flex-col items-start text-left leading-none">
                                            <span className="text-[8px] font-bold uppercase tracking-wider text-slate-400/90">{stage.label}</span>
                                            <span className={`mt-0.5 text-sm font-extrabold ${statusFilter === stage.key ? stage.number : 'text-slate-200'}`}>{formatNumber(stage.value)}</span>
                                        </span>
                                    </button>
                                </React.Fragment>
                            ))}

                            <div className="mx-1 h-5 w-px shrink-0 self-center bg-slate-900" />

                            {[
                                {
                                    key: 'failed', label: 'Failed', value: counts.failed,
                                    active: '-translate-y-0.5 border-red-500/35 bg-red-500/5',
                                    bar: 'bg-red-500/55', number: 'text-red-400',
                                },
                                {
                                    key: 'cancelled', label: 'Cancelled', value: counts.cancelled,
                                    active: '-translate-y-0.5 border-slate-500/35 bg-slate-500/5',
                                    bar: 'bg-slate-500/55', number: 'text-slate-300',
                                },
                            ].map((stage) => (
                                <button
                                    key={stage.key}
                                    type="button"
                                    onClick={() => {
                                        setPage(0);
                                        setStatusFilter(statusFilter === stage.key ? '' : stage.key);
                                    }}
                                    className={`relative flex flex-1 items-center overflow-hidden rounded-md border py-1 pl-3 pr-2 transition-all duration-300 ${
                                        statusFilter === stage.key
                                            ? stage.active
                                            : 'border-transparent bg-slate-900/25 hover:-translate-y-0.5 hover:border-slate-800/60 hover:bg-slate-900/40'
                                    }`}
                                >
                                    <span className={`absolute bottom-1 left-0 top-1 w-0.5 rounded-r ${stage.bar}`} />
                                    <span className="flex flex-col items-start text-left leading-none">
                                        <span className="text-[8px] font-bold uppercase tracking-wider text-slate-400/90">{stage.label}</span>
                                        <span className={`mt-0.5 text-sm font-extrabold ${statusFilter === stage.key ? stage.number : 'text-slate-200'}`}>{formatNumber(stage.value)}</span>
                                    </span>
                                </button>
                            ))}
                        </div>
                    </div>
                </section>

                <section
                    aria-labelledby="simulation-tasks-heading"
                    className="relative z-10 flex flex-col gap-3.5 rounded-3xl border border-slate-900/90 bg-[#070b13]/65 p-5 shadow-2xl backdrop-blur-md"
                >
                    <div className="relative z-20 flex flex-wrap items-center gap-3 rounded-2xl border border-slate-800/60 bg-[#0a0f1d] p-3 shadow-md">
                        <div className="min-w-[240px] flex-1">
                            <div className="relative">
                                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
                                <Input
                                    id="simulation-task-search"
                                    className="rounded-xl pl-9 pr-4 text-xs font-medium"
                                    type="search"
                                    placeholder="Search task name, scenario, backend, or dataset..."
                                    value={searchInput}
                                    onChange={(event) => setSearchInput(event.target.value)}
                                />
                            </div>
                        </div>
                        <div id="simulation-model-filter" className="w-48 shrink-0">
                            <MultiSelectDropdown
                                label="Model"
                                options={facets.models}
                                selected={advancedFilters.model ? new Set([advancedFilters.model]) : new Set()}
                                onChange={(value) => {
                                    setPage(0);
                                    setAdvancedFilters((current) => ({
                                        ...current,
                                        model: value === current.model ? '' : value,
                                    }));
                                }}
                                formatLabel={(value) => value}
                            />
                        </div>
                        <div id="simulation-dataset-filter" className="w-48 shrink-0 border-r border-slate-800/40 pr-3">
                            <MultiSelectDropdown
                                label="Dataset"
                                options={facets.datasets}
                                selected={advancedFilters.dataset ? new Set([advancedFilters.dataset]) : new Set()}
                                onChange={(value) => {
                                    setPage(0);
                                    setAdvancedFilters((current) => ({
                                        ...current,
                                        dataset: value === current.dataset ? '' : value,
                                    }));
                                }}
                                formatLabel={(value) => value}
                            />
                        </div>
                        <Button variant="secondary" size="sm" onClick={openAdvancedFilters}>
                            <SlidersHorizontal className="h-3.5 w-3.5" />
                            Advanced Filters{activeAdvancedFilterCount > 0 ? ` (${activeAdvancedFilterCount})` : ''}
                        </Button>
                    </div>

                    <div className="flex min-h-[52px] flex-col items-start justify-between gap-3 border-b border-slate-800/60 px-4 py-2.5 sm:flex-row sm:items-center">
                        <div className="flex items-center gap-2">
                            <Server className="h-[15px] w-[15px] text-cyan-400" />
                            <h2 id="simulation-tasks-heading" className="text-sm font-bold text-slate-300">
                                {formatNumber(total)} Matching Task{total === 1 ? '' : 's'}
                            </h2>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button variant="secondary" size="sm" onClick={() => loadTasks()}>
                                <RefreshCw className="h-3 w-3" /> Refresh
                            </Button>
                            {(statusFilter || searchInput || activeAdvancedFilterCount > 0) && (
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={clearAllFilters}
                                >
                                    Clear Filters
                                </Button>
                            )}
                        </div>
                    </div>
                    {listLoading ? (
                        <div className="flex items-center justify-center gap-2 rounded-2xl border border-slate-800 bg-slate-900/80 py-12 text-sm text-slate-400">
                            <Spinner /> Loading tasks…
                        </div>
                    ) : tasks.length === 0 ? (
                        <div className="rounded-2xl border border-slate-800 bg-slate-900/80">
                            <EmptyState
                                icon={<Activity className="h-8 w-8" />}
                                title="No simulation tasks found"
                                message={statusFilter || search || activeAdvancedFilterCount > 0 ? 'Adjust the filters or create a new task.' : 'Create a task to replay a production trace.'}
                                action={<Button variant="sky" onClick={openNewTask}><Plus className="h-3.5 w-3.5" /> New Task</Button>}
                            />
                        </div>
                    ) : (
                        <div className="flex flex-col gap-2">
                            {tasks.map((item) => {
                                const id = item.id || item.task_id;
                                const status = String(item.status || '').toLowerCase();
                                const metrics = taskMetrics(item);
                                const isSelected = id === taskId;
                                const itemProgress = Math.max(0, Math.min(100, Number(item.progress_percent ?? item.progress ?? 0)));
                                const itemTimeline = Array.isArray(item?.live_summary?.completion_timeline)
                                    ? item.live_summary.completion_timeline.map((point) => ({
                                        ...point,
                                        time_seconds: point.end_seconds,
                                    }))
                                    : [];
                                return (
                                    <article
                                        key={id}
                                        role="button"
                                        tabIndex={0}
                                        onClick={() => openTaskDetails(item)}
                                        onKeyDown={(event) => {
                                            if (event.key === 'Enter' || event.key === ' ') {
                                                event.preventDefault();
                                                openTaskDetails(item);
                                            }
                                        }}
                                        className={`relative cursor-pointer overflow-hidden rounded-lg border p-4 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/50 ${
                                            isSelected
                                                ? 'border-cyan-500/60 bg-cyan-950/15 ring-1 ring-cyan-500/30'
                                                : 'border-slate-800 bg-slate-900 hover:border-slate-700 hover:bg-slate-800/50'
                                        }`}
                                    >
                                        {status === 'running' && itemTimeline.length > 0 && (
                                            <div
                                                aria-hidden="true"
                                                className="pointer-events-none absolute inset-y-0 right-0 z-0 w-3/4 opacity-20 [mask-image:linear-gradient(to_right,transparent,black_28%)]"
                                            >
                                                <ResponsiveContainer width="100%" height="100%">
                                                    <AreaChart data={itemTimeline} margin={{ top: 8, right: 0, left: 0, bottom: 0 }}>
                                                        <Area
                                                            type="monotone"
                                                            dataKey="arrived_requests"
                                                            stroke="#60a5fa"
                                                            strokeWidth={1.5}
                                                            fill="#60a5fa"
                                                            fillOpacity={0.2}
                                                            dot={false}
                                                            isAnimationActive={false}
                                                        />
                                                        <Area
                                                            type="monotone"
                                                            dataKey="successful_requests"
                                                            stroke="#34d399"
                                                            strokeWidth={1.5}
                                                            fill="#34d399"
                                                            fillOpacity={0.2}
                                                            dot={false}
                                                            isAnimationActive={false}
                                                        />
                                                        <Area
                                                            type="monotone"
                                                            dataKey="failed_requests"
                                                            stroke="#fb7185"
                                                            strokeWidth={1.5}
                                                            fill="#fb7185"
                                                            fillOpacity={0.2}
                                                            dot={false}
                                                            isAnimationActive={false}
                                                        />
                                                    </AreaChart>
                                                </ResponsiveContainer>
                                            </div>
                                        )}
                                        <div className="relative z-10 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
                                            <div className="min-w-0 flex-1">
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <h3 className="truncate text-sm font-semibold text-slate-100">{item.name || 'Simulation task'}</h3>
                                                    <StatusChip
                                                        status={taskStatusChip(status)}
                                                        label={displayName(status)}
                                                        pulse={status === 'running'}
                                                    />
                                                </div>
                                                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                                                    <span><span className="text-slate-600">Scenario:</span> {scenarioDisplayName(item.scenario) || '—'}</span>
                                                    <span><span className="text-slate-600">Model:</span> {item.model_name || '—'}</span>
                                                    <span><span className="text-slate-600">Backend:</span> {displayName(taskBackend(item))}</span>
                                                    <span className="max-w-full truncate"><span className="text-slate-600">Dataset:</span> {taskDataset(item)}</span>
                                                    <span><span className="text-slate-600">Created:</span> {item.created_at ? new Date(item.created_at).toLocaleString() : '—'}</span>
                                                </div>
                                                {RUNNING_STATUSES.has(status) && (
                                                    <div className="mt-3 max-w-xl">
                                                        <div className="mb-1 flex items-center justify-between gap-3 text-[10px] text-slate-400">
                                                            <span className="truncate">{item.progress_message || displayName(status)}</span>
                                                            <span className="shrink-0 font-mono text-cyan-300">{formatNumber(itemProgress, '%')}</span>
                                                        </div>
                                                        <div className="h-1.5 overflow-hidden rounded-full bg-slate-800" role="progressbar" aria-valuenow={itemProgress} aria-valuemin="0" aria-valuemax="100">
                                                            <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-cyan-400 transition-all duration-700" style={{ width: `${itemProgress}%` }} />
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                            <div className="grid grid-cols-2 gap-x-5 gap-y-2 text-xs sm:grid-cols-4">
                                                <div><div className="text-slate-600">Req/s</div><div className="font-semibold text-slate-300">{formatNumber(metrics.requestRate)}</div></div>
                                                <div>
                                                    <div className="text-slate-600">TTFT</div>
                                                    <div className={`font-semibold ${metrics.ttft === null || metrics.ttftSloMs === null ? 'text-slate-300' : metrics.ttft > metrics.ttftSloMs ? 'text-rose-300' : 'text-emerald-300'}`}>
                                                        {formatMilliseconds(metrics.ttft)}
                                                    </div>
                                                </div>
                                                <div>
                                                    <div className="text-slate-600">TPOT</div>
                                                    <div className={`font-semibold ${metrics.tpot === null || metrics.tpotSloMs === null ? 'text-slate-300' : metrics.tpot > metrics.tpotSloMs ? 'text-rose-300' : 'text-emerald-300'}`}>
                                                        {formatMilliseconds(metrics.tpot)}
                                                    </div>
                                                </div>
                                                <div>
                                                    <div className="text-slate-600">Error Rate</div>
                                                    <div className={`font-semibold ${
                                                        metrics.errorRate === null
                                                            ? 'text-slate-300'
                                                            : metrics.errorRateSlo === null
                                                                ? metrics.errorRate > 0 ? 'text-rose-300' : 'text-emerald-300'
                                                                : metrics.errorRate > metrics.errorRateSlo ? 'text-rose-300' : 'text-emerald-300'
                                                    }`}>
                                                        {formatNumber(metrics.errorRate, '%')}
                                                    </div>
                                                </div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                {RUNNING_STATUSES.has(status) ? (
                                                    <Button
                                                        variant="dangerOutline"
                                                        size="sm"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            stopTask(item);
                                                        }}
                                                        onKeyDown={(event) => event.stopPropagation()}
                                                        disabled={!STOPPABLE_STATUSES.has(status)}
                                                        isLoading={stoppingTaskId === id}
                                                    >
                                                        <Square className="h-3.5 w-3.5" /> Stop
                                                    </Button>
                                                ) : (
                                                    <Button
                                                        variant="secondary"
                                                        size="sm"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            rerunSimulationTask(item);
                                                        }}
                                                        onKeyDown={(event) => event.stopPropagation()}
                                                        isLoading={rerunningTaskId === id}
                                                    >
                                                        <RefreshCw className="h-3.5 w-3.5" /> Rerun
                                                    </Button>
                                                )}
                                                {!RUNNING_STATUSES.has(status) && (
                                                    <Button
                                                        variant="dangerOutline"
                                                        size="sm"
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            deleteSimulationTask(item);
                                                        }}
                                                        onKeyDown={(event) => event.stopPropagation()}
                                                        isLoading={deletingTaskId === id}
                                                        title="Delete task and all backend data"
                                                    >
                                                        <Trash2 className="h-3.5 w-3.5" /> Delete
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    </article>
                                );
                            })}
                            <div className="mt-2 flex flex-col gap-3 border-t border-slate-800/60 px-1 pt-4 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between">
                                <span>
                                    Showing {formatNumber(pageStart)}–{formatNumber(pageEnd)} of {formatNumber(total)} tasks
                                </span>
                                <div className="flex items-center gap-2">
                                    <label htmlFor="simulation-page-size" className="text-slate-500">Rows per page</label>
                                    <Select
                                        id="simulation-page-size"
                                        className="w-20"
                                        value={String(pageSize)}
                                        onChange={(event) => {
                                            setPageSize(Number(event.target.value));
                                            setPage(0);
                                        }}
                                    >
                                        {[5, 7, 10, 20, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
                                    </Select>
                                    <Button variant="secondary" size="sm" disabled={page === 0} onClick={() => setPage((current) => Math.max(0, current - 1))} aria-label="Previous page">
                                        <ChevronLeft className="h-3.5 w-3.5" />
                                    </Button>
                                    <span className="min-w-20 text-center text-slate-300">Page {page + 1} of {totalPages}</span>
                                    <Button variant="secondary" size="sm" disabled={page + 1 >= totalPages} onClick={() => setPage((current) => Math.min(totalPages - 1, current + 1))} aria-label="Next page">
                                        <ChevronRight className="h-3.5 w-3.5" />
                                    </Button>
                                </div>
                            </div>
                        </div>
                    )}
                </section>

                {typeof document !== 'undefined' && isAdvancedOpen && createPortal(
                    <div
                        className="fixed inset-0 z-[55] cursor-pointer bg-black/40 backdrop-blur-[1.5px]"
                        onClick={() => setIsAdvancedOpen(false)}
                    />,
                    document.body,
                )}
                {typeof document !== 'undefined' && createPortal(
                    <aside
                        aria-label="Advanced simulation task filters"
                        className={`fixed right-4 top-20 z-[60] flex h-[calc(100vh-6rem)] w-[420px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-3xl border border-slate-900 bg-slate-950/95 shadow-2xl backdrop-blur-xl transition-transform duration-300 ${
                            isAdvancedOpen ? 'translate-x-0' : 'translate-x-[calc(100%+2rem)]'
                        }`}
                    >
                        <div className="flex items-center justify-between border-b border-slate-900/60 bg-slate-950/40 p-4">
                            <div className="flex items-center gap-2">
                                <SlidersHorizontal className="h-4 w-4 text-cyan-400" />
                                <span className="text-sm font-bold tracking-wide text-white">Advanced Filters</span>
                            </div>
                            <button
                                type="button"
                                aria-label="Close advanced filters"
                                onClick={() => setIsAdvancedOpen(false)}
                                className="cursor-pointer rounded-lg p-1 text-slate-500 transition-all hover:bg-slate-900 hover:text-white"
                            >
                                <X className="h-4 w-4" />
                            </button>
                        </div>

                        <div className="custom-scrollbar flex-1 space-y-6 overflow-y-auto p-5">
                            <section className="space-y-3.5 rounded-xl border border-slate-900/60 bg-slate-950/20 p-4">
                                <h3 className="border-b border-slate-800/60 pb-1.5 text-[10px] font-black uppercase tracking-wider text-cyan-400">Execution</h3>
                                <div>
                                    <Label htmlFor="simulation-filter-backend">Backend</Label>
                                    <Select
                                        id="simulation-filter-backend"
                                        value={draftAdvancedFilters.backend}
                                        onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, backend: event.target.value }))}
                                    >
                                        <option value="">Any backend</option>
                                        {facets.backends.map((value) => <option key={value} value={value}>{displayName(value)}</option>)}
                                    </Select>
                                </div>
                                <div>
                                    <Label htmlFor="simulation-filter-model">Model</Label>
                                    <Select
                                        id="simulation-filter-model"
                                        value={draftAdvancedFilters.model}
                                        onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, model: event.target.value }))}
                                    >
                                        <option value="">Any model</option>
                                        {facets.models.map((value) => <option key={value} value={value}>{value}</option>)}
                                    </Select>
                                </div>
                            </section>

                            <section className="space-y-3.5 rounded-xl border border-slate-900/60 bg-slate-950/20 p-4">
                                <h3 className="border-b border-slate-800/60 pb-1.5 text-[10px] font-black uppercase tracking-wider text-cyan-400">Workload</h3>
                                <div>
                                    <Label htmlFor="simulation-filter-dataset">Dataset</Label>
                                    <Select
                                        id="simulation-filter-dataset"
                                        value={draftAdvancedFilters.dataset}
                                        onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, dataset: event.target.value }))}
                                    >
                                        <option value="">Any dataset</option>
                                        {facets.datasets.map((value) => <option key={value} value={value}>{displayName(value)}</option>)}
                                    </Select>
                                </div>
                                <div>
                                    <Label htmlFor="simulation-filter-trace-format">Trace format</Label>
                                    <Select
                                        id="simulation-filter-trace-format"
                                        value={draftAdvancedFilters.traceFormat}
                                        onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, traceFormat: event.target.value }))}
                                    >
                                        <option value="">Any trace format</option>
                                        {facets.trace_formats.map((value) => <option key={value} value={value}>{displayName(value)}</option>)}
                                    </Select>
                                </div>
                            </section>

                            <section className="space-y-3.5 rounded-xl border border-slate-900/60 bg-slate-950/20 p-4">
                                <h3 className="border-b border-slate-800/60 pb-1.5 text-[10px] font-black uppercase tracking-wider text-cyan-400">Target</h3>
                                <div>
                                    <Label htmlFor="simulation-filter-endpoint">Endpoint contains</Label>
                                    <Input
                                        id="simulation-filter-endpoint"
                                        list="simulation-endpoint-options"
                                        placeholder="Host or URL"
                                        value={draftAdvancedFilters.endpoint}
                                        onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, endpoint: event.target.value }))}
                                    />
                                    <datalist id="simulation-endpoint-options">
                                        {facets.endpoints.map((value) => <option key={value} value={value} />)}
                                    </datalist>
                                </div>
                            </section>

                            <section className="space-y-3.5 rounded-xl border border-slate-900/60 bg-slate-950/20 p-4">
                                <h3 className="border-b border-slate-800/60 pb-1.5 text-[10px] font-black uppercase tracking-wider text-cyan-400">Created Time</h3>
                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <Label htmlFor="simulation-filter-created-after">From</Label>
                                        <Input
                                            id="simulation-filter-created-after"
                                            type="date"
                                            value={draftAdvancedFilters.createdAfter}
                                            onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, createdAfter: event.target.value }))}
                                        />
                                    </div>
                                    <div>
                                        <Label htmlFor="simulation-filter-created-before">To</Label>
                                        <Input
                                            id="simulation-filter-created-before"
                                            type="date"
                                            value={draftAdvancedFilters.createdBefore}
                                            onChange={(event) => setDraftAdvancedFilters((current) => ({ ...current, createdBefore: event.target.value }))}
                                        />
                                    </div>
                                </div>
                                {advancedDateInvalid && <p className="text-xs text-red-400">The From date must not be later than the To date.</p>}
                            </section>
                        </div>

                        <div className="flex items-center justify-between border-t border-slate-900/60 bg-slate-950/60 p-4">
                            <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => setDraftAdvancedFilters({ ...EMPTY_ADVANCED_FILTERS })}
                            >
                                Clear All
                            </Button>
                            <div className="flex gap-2">
                                <Button variant="secondary" size="sm" onClick={() => setIsAdvancedOpen(false)}>Cancel</Button>
                                <Button
                                    variant="sky"
                                    size="sm"
                                    disabled={advancedDateInvalid}
                                    onClick={() => {
                                        setPage(0);
                                        setAdvancedFilters({ ...draftAdvancedFilters });
                                        setIsAdvancedOpen(false);
                                    }}
                                >
                                    Apply Filters
                                </Button>
                            </div>
                        </div>
                    </aside>,
                    document.body,
                )}

                <div className="space-y-6">
                    <Modal
                        isOpen={Boolean(taskPendingDelete)}
                        onClose={deletingTaskId ? undefined : closeDeleteConfirmation}
                        closeOnBackdrop={!deletingTaskId}
                        closeOnEscape={!deletingTaskId}
                        size="md"
                        title={(
                            <span className="flex items-center gap-3">
                                <span className="rounded-lg bg-rose-500/15 p-2 text-rose-400">
                                    <Trash2 className="h-5 w-5" />
                                </span>
                                Delete Simulation Task
                            </span>
                        )}
                        subtitle="This action cannot be undone."
                        footer={(
                            <>
                                <Button variant="secondary" onClick={closeDeleteConfirmation} disabled={Boolean(deletingTaskId)}>
                                    Cancel
                                </Button>
                                <Button variant="dangerOutline" onClick={confirmDeleteSimulationTask} isLoading={Boolean(deletingTaskId)}>
                                    <Trash2 className="h-3.5 w-3.5" /> Delete Task
                                </Button>
                            </>
                        )}
                    >
                        <div className="space-y-4">
                            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 p-4">
                                <div className="flex items-start gap-3">
                                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                                    <div>
                                        <p className="text-sm font-semibold text-rose-100">
                                            Delete “{taskPendingDelete?.name || taskPendingDelete?.id || taskPendingDelete?.task_id}”?
                                        </p>
                                        <p className="mt-1 text-xs leading-relaxed text-rose-200/70">
                                            The task record, results, logs, and all backend artifacts will be permanently removed.
                                        </p>
                                    </div>
                                </div>
                            </div>
                            {deleteError && (
                                <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                    {deleteError}
                                </p>
                            )}
                        </div>
                    </Modal>

                    <Modal
                        isOpen={isNewTaskOpen}
                        onClose={submitting ? undefined : () => setIsNewTaskOpen(false)}
                        title="New Simulation Task"
                        subtitle={`Step ${wizardStep + 1} of ${TASK_WIZARD_STEPS.length} · ${TASK_WIZARD_STEPS[wizardStep]}`}
                        size="xl"
                        closeOnBackdrop={!submitting}
                        closeOnEscape={!submitting}
                        footer={(
                            <>
                                <Button variant="outline" onClick={() => setIsNewTaskOpen(false)} disabled={submitting}>Cancel</Button>
                                {wizardStep > 0 && (
                                    <Button
                                        variant="outline"
                                        disabled={submitting}
                                        onClick={() => {
                                            setErrors([]);
                                            setWizardStep((current) => current - 1);
                                        }}
                                    >
                                        Back
                                    </Button>
                                )}
                                {wizardStep < TASK_WIZARD_STEPS.length - 1 ? (
                                    <Button variant="sky" onClick={advanceWizard} disabled={downloading}>
                                        Next <ArrowRight className="h-3.5 w-3.5" />
                                    </Button>
                                ) : (
                                    <Button variant="sky" onClick={startTask} isLoading={submitting}>
                                        <Play className="h-3.5 w-3.5" /> Create Task
                                    </Button>
                                )}
                            </>
                        )}
                    >
                    <div className="mx-auto max-w-4xl space-y-6">
                        <ol className="grid grid-cols-4 gap-2" aria-label="Task creation progress">
                            {TASK_WIZARD_STEPS.map((label, index) => (
                                <li key={label} className="min-w-0">
                                    <div className={`h-1.5 rounded-full transition-colors ${index <= wizardStep ? 'bg-cyan-400' : 'bg-slate-800'}`} />
                                    <div className={`mt-2 truncate text-[10px] font-bold uppercase tracking-wider ${index === wizardStep ? 'text-cyan-300' : 'text-slate-500'}`}>
                                        {index + 1}. {label}
                                    </div>
                                </li>
                            ))}
                        </ol>
                        {actionError && (
                            <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {actionError}
                            </div>
                        )}
                        {wizardStep === 3 && <section aria-labelledby="basic-information-heading">
                            <h2 id="basic-information-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <Info className="h-5 w-5 text-cyan-400" /> Basic Information
                            </h2>
                            <div className="space-y-4">
                                <div>
                                    <Label htmlFor="simulation-run-name">Task name</Label>
                                    <Input id="simulation-run-name" value={form.runName} onChange={(event) => update('runName', event.target.value)} />
                                </div>
                                <div>
                                    <Label htmlFor="simulation-description">Description</Label>
                                    <Textarea
                                        id="simulation-description"
                                        rows={2}
                                        placeholder="Task description..."
                                        value={form.description}
                                        onChange={(event) => update('description', event.target.value)}
                                    />
                                </div>
                                <p className="text-xs text-slate-500">
                                    Data will be saved under <code className="rounded bg-slate-950/70 px-1.5 py-0.5">~/.cache/llm-d-bench/simulations/&#123;task-id&#125;/</code>
                                </p>
                            </div>
                        </section>}

                        {wizardStep === 0 && <section aria-labelledby="benchmark-endpoint-heading">
                            <h2 id="benchmark-endpoint-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <Gauge className="h-5 w-5 text-cyan-400" /> Benchmark &amp; Endpoint
                            </h2>
                            <div className="space-y-5">
                                <div className="rounded-lg border border-violet-500/25 bg-violet-500/5 p-4">
                                    <div className="mb-3">
                                        <h3 className="text-sm font-semibold text-violet-200">Benchmark Backend</h3>
                                        <p className="mt-1 text-[11px] text-slate-500">Select the tool that will generate and replay benchmark traffic.</p>
                                    </div>
                                    <Label htmlFor="simulation-backend">Benchmark tool</Label>
                                    <Select
                                        id="simulation-backend"
                                        value={form.backend}
                                        onChange={(event) => chooseBackend(event.target.value)}
                                    >
                                        {backends.map((backend) => {
                                            const value = backend.name || backend.id || backend.value;
                                            return (
                                                <option
                                                    key={value}
                                                    value={value}
                                                    disabled={backend.available === false}
                                                >
                                                    {backend.display_name || backend.label || displayName(value)}
                                                    {backend.available === false ? ' (Unavailable)' : ''}
                                                </option>
                                            );
                                        })}
                                    </Select>
                                    {selectedBackend && (
                                        <p className="mt-1 text-[10px] text-slate-500">
                                            {selectedBackend.version && `Version ${selectedBackend.version} · `}
                                            {selectedBackend.available === false
                                                ? selectedBackend.unavailable_reason || 'Unavailable'
                                                : `${selectedBackend.display_name || displayName(form.backend)} is ready`}
                                        </p>
                                    )}
                                    <details className="mt-4 rounded-lg border border-violet-500/20 bg-slate-950/30">
                                        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-3 text-xs font-bold uppercase tracking-wider text-slate-400 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50">
                                            <SlidersHorizontal className="h-4 w-4" /> Advanced backend settings
                                        </summary>
                                        <div className="grid gap-4 border-t border-violet-500/15 p-4 sm:grid-cols-2 lg:grid-cols-3">
                                            {form.backend === 'trace-replayer' ? [
                                                ['numProducer', 'Producers', '1'],
                                                ['channelCapacity', 'Channel capacity', '1'],
                                                ['threads', 'Threads', '1'],
                                                ['earlyStopErrorThreshold', 'Error stop threshold', '0'],
                                            ].map(([key, label, min]) => (
                                                <div key={key}>
                                                    <Label htmlFor={`simulation-${key}`}>{label}</Label>
                                                    <Input id={`simulation-${key}`} type="number" min={min} value={form[key]} onChange={(event) => update(key, event.target.value)} />
                                                </div>
                                            )) : (
                                                <>
                                                    <div>
                                                        <Label htmlFor="simulation-timeout">Prism execution timeout (seconds)</Label>
                                                        <Input id="simulation-timeout" type="number" min="1" value={form.traceTimeoutSeconds} onChange={(event) => update('traceTimeoutSeconds', event.target.value)} />
                                                    </div>
                                                    {aiperfAdvancedOptions.map((option) => {
                                                        const formKey = AIPERF_OPTION_FORM_KEYS[option.name];
                                                        return (
                                                            <div key={option.name}>
                                                                <Label htmlFor={`simulation-${formKey}`}>{option.label}</Label>
                                                                <Input
                                                                    id={`simulation-${formKey}`}
                                                                    type="number"
                                                                    min={option.minimum}
                                                                    max={option.maximum}
                                                                    step="1"
                                                                    placeholder={option.default === undefined ? 'Optional' : undefined}
                                                                    value={form[formKey]}
                                                                    onChange={(event) => update(formKey, event.target.value)}
                                                                />
                                                            </div>
                                                        );
                                                    })}
                                                </>
                                            )}
                                        </div>
                                    </details>
                                </div>

                                <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-4">
                                <div className="mb-4 flex items-center gap-2">
                                    <Server className="h-4 w-4 text-emerald-400" />
                                    <div>
                                        <h3 className="text-sm font-semibold text-emerald-200">Inference Endpoint</h3>
                                        <p className="mt-0.5 text-[11px] text-slate-500">Configure the model-serving endpoint that receives benchmark requests.</p>
                                    </div>
                                </div>
                                <div className="mb-4 flex flex-wrap gap-5 border-b border-cyan-500/15 pb-4">
                                    <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
                                        <input
                                            type="radio"
                                            name="simulation-endpoint-mode"
                                            value="deployment"
                                            checked={form.endpointMode === 'deployment'}
                                            onChange={(event) => chooseEndpointMode(event.target.value)}
                                            className="accent-emerald-500"
                                        />
                                        <span>Cluster Deployment</span>
                                    </label>
                                    <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-200">
                                        <input
                                            type="radio"
                                            name="simulation-endpoint-mode"
                                            value="external"
                                            checked={form.endpointMode === 'external'}
                                            onChange={(event) => chooseEndpointMode(event.target.value)}
                                            className="accent-emerald-500"
                                        />
                                        Endpoint URL
                                    </label>
                                </div>

                                {form.endpointMode === 'deployment' ? (
                                    <div className="mb-4 rounded-lg border border-emerald-500/20 bg-slate-950/35 p-4">
                                        <div className="grid gap-4 sm:grid-cols-[1fr_1.5fr_auto] sm:items-end">
                                            <div>
                                                <Label htmlFor="simulation-endpoint-cluster">Cluster</Label>
                                                <Select
                                                    id="simulation-endpoint-cluster"
                                                    value={form.endpointClusterId}
                                                    onChange={(event) => {
                                                        update('endpointClusterId', event.target.value);
                                                        void loadEndpointDeployments(event.target.value);
                                                    }}
                                                    disabled={endpointClustersLoading || connectingDeployment}
                                                >
                                                    <option value="">
                                                        {endpointClustersLoading
                                                            ? 'Loading clusters…'
                                                            : endpointClusters.length
                                                                ? 'Choose a cluster…'
                                                                : 'No ready clusters'}
                                                    </option>
                                                    {endpointClusters.map((cluster) => (
                                                        <option key={cluster.id} value={cluster.id}>
                                                            {cluster.name || cluster.id}
                                                        </option>
                                                    ))}
                                                </Select>
                                            </div>
                                            <div>
                                                <Label htmlFor="simulation-endpoint-deployment">Deployment</Label>
                                                <Select
                                                    id="simulation-endpoint-deployment"
                                                    value={form.endpointDeployment}
                                                    onChange={(event) => void connectDeploymentEndpoint(event.target.value)}
                                                    disabled={endpointDeploymentsLoading || connectingDeployment || !form.endpointClusterId || endpointDeployments.length === 0}
                                                >
                                                    <option value="">
                                                        {endpointDeploymentsLoading
                                                            ? 'Loading deployments…'
                                                            : endpointDeployments.length
                                                                ? 'Choose a deployment…'
                                                                : 'No ready deployments'}
                                                    </option>
                                                    {endpointDeployments.map((deployment) => {
                                                        const key = deployment.execution_id;
                                                        return (
                                                            <option key={key} value={key}>
                                                                {deployment.name || deployment.model_name || key} · {deployment.namespace}
                                                            </option>
                                                        );
                                                    })}
                                                </Select>
                                            </div>
                                            <Button
                                                variant="secondary"
                                                onClick={() => {
                                                    void loadEndpointClusters();
                                                    if (form.endpointClusterId) void loadEndpointDeployments(form.endpointClusterId);
                                                }}
                                                isLoading={endpointClustersLoading}
                                                disabled={connectingDeployment}
                                            >
                                                <RefreshCw className="h-3.5 w-3.5" /> Refresh
                                            </Button>
                                        </div>
                                        {connectingDeployment && (
                                            <p className="mt-3 flex items-center gap-2 text-xs text-amber-300">
                                                <Spinner /> Resolving deployment endpoint…
                                            </p>
                                        )}
                                        {endpointDeploymentError && (
                                            <p role="alert" className="mt-3 text-xs text-rose-300">{endpointDeploymentError}</p>
                                        )}
                                        {form.endpointUrl && (
                                            <div className="mt-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs">
                                                <div className="font-semibold text-emerald-300">Endpoint ready</div>
                                                <div className="mt-1 font-mono text-slate-400">{form.endpointUrl}</div>
                                            </div>
                                        )}
                                    </div>
                                ) : (
                                    <div className="mb-4">
                                        <Label htmlFor="simulation-endpoint">Endpoint URL</Label>
                                        <Input id="simulation-endpoint" type="url" placeholder="http://inference.example:8000" value={form.endpointUrl} onChange={(event) => updateExternalEndpoint(event.target.value)} />
                                    </div>
                                )}

                                <div>
                                        <Label htmlFor="simulation-model">Model</Label>
                                        {modelsLoading ? (
                                            <div className="flex min-h-10 items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 text-xs text-slate-400">
                                                <Spinner /> Loading models from /v1/models…
                                            </div>
                                        ) : endpointModels.length > 1 ? (
                                            <Select id="simulation-model" value={form.modelName} onChange={(event) => update('modelName', event.target.value)}>
                                                <option value="">Choose a model…</option>
                                                {endpointModels.map((model) => <option key={model} value={model}>{model}</option>)}
                                            </Select>
                                        ) : endpointModels.length === 1 ? (
                                            <Input id="simulation-model" value={form.modelName} readOnly />
                                        ) : (
                                            <Input id="simulation-model" placeholder="meta-llama/Llama-3.1-8B-Instruct" value={form.modelName} onChange={(event) => update('modelName', event.target.value)} />
                                        )}
                                        {endpointModels.length === 1 && (
                                            <p className="mt-1 text-[10px] text-emerald-400">Automatically selected from the endpoint.</p>
                                        )}
                                        {modelDiscoveryError && (
                                            <p className="mt-1 text-[10px] text-amber-300">{modelDiscoveryError}</p>
                                        )}
                                </div>
                            </div>
                            </div>
                        </section>}

                        {wizardStep === 1 && <section aria-labelledby="scenario-configuration-heading">
                            <h2 id="scenario-configuration-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <MessageSquareText className="h-5 w-5 text-cyan-400" /> Scenario
                            </h2>
                            <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-4">
                                <fieldset>
                                    <legend className="mb-2 text-xs font-semibold text-slate-400">
                                        Scenarios supported by {selectedBackend?.display_name || displayName(form.backend)}
                                    </legend>
                                    <ToggleGroup
                                        options={availableScenarios}
                                        value={form.scenario}
                                        onChange={chooseScenario}
                                        fullWidth
                                    />
                                </fieldset>
                                <p className="mt-3 text-xs text-slate-500">
                                    The backend defines the scenario abstraction. Selecting a scenario determines which trace datasets are available.
                                </p>
                            </div>
                        </section>}

                        {wizardStep === 1 && <section aria-labelledby="workload-configuration-heading">
                            <h2 id="workload-configuration-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <MessageSquareText className="h-5 w-5 text-violet-400" /> Workload
                            </h2>
                            <div className="rounded-lg border border-violet-500/20 bg-violet-500/5 p-4">
                                <label className="mb-4 flex items-center gap-2 text-sm font-medium text-slate-200">
                                    <input type="radio" checked readOnly className="accent-violet-500" />
                                    Trace replay
                                </label>
                                {datasetDownloadError && (
                                    <div role="alert" className="mb-4 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                                        <span>{datasetDownloadError}</span>
                                    </div>
                                )}
                                {catalogLoading ? (
                                    <div className="flex items-center gap-2 py-6 text-sm text-slate-400"><Spinner /> Loading datasets…</div>
                                ) : !form.scenario ? (
                                    <EmptyState
                                        icon={<MessageSquareText className="h-8 w-8" />}
                                        title="Choose a scenario first"
                                        message="The selected backend and scenario determine the available trace datasets."
                                    />
                                ) : compatibleDatasets.length ? (
                                    <div className="space-y-4">
                                        <div>
                                            <Label htmlFor="simulation-dataset">Trace dataset</Label>
                                            <Select id="simulation-dataset" value={form.dataset} onChange={(event) => chooseDataset(event.target.value)}>
                                                <option value="">Choose a dataset…</option>
                                                {compatibleDatasets.map((item) => {
                                                    const value = item.name || item.id || item.value;
                                                    return <option key={value} value={value}>{item.display_name || item.label || displayName(value)}</option>;
                                                })}
                                            </Select>
                                        </div>
                                        {selectedDataset && (
                                            <div className="rounded-lg border border-violet-500/20 bg-slate-950/40 p-3">
                                                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                                                    <div className="min-w-0">
                                                        <div className="flex flex-wrap items-center gap-2">
                                                            <span className="text-sm font-semibold text-slate-200">{selectedDataset.display_name || displayName(form.dataset)}</span>
                                                            <Badge tone={selectedDataset.downloaded ? 'success' : 'neutral'}>
                                                                {isPublicDataset
                                                                    ? 'Managed by AIPerf'
                                                                    : selectedDataset.downloaded ? 'Downloaded' : 'Not downloaded'}
                                                            </Badge>
                                                            {selectedDataset.license && <Badge>{selectedDataset.license}</Badge>}
                                                        </div>
                                                        <p className="mt-1 text-xs text-slate-400">{selectedDataset.description}</p>
                                                        <p className="mt-2 break-all font-mono text-[10px] text-slate-500">
                                                            {form.tracePath || selectedDataset.path}
                                                            {formatBytes(selectedDataset.size_bytes) && ` · ${formatBytes(selectedDataset.size_bytes)}`}
                                                        </p>
                                                    </div>
                                                    {!isPublicDataset && <Button className="w-full sm:w-auto" onClick={downloadDataset} isLoading={downloading} variant={selectedDataset.downloaded ? 'secondary' : 'sky'}>
                                                        <Download className="h-3.5 w-3.5" />
                                                        {selectedDataset.downloaded ? 'Download again' : 'Download dataset'}
                                                    </Button>}
                                                </div>
                                            </div>
                                        )}
                                        {isPublicDataset && (
                                            <div className="rounded-xl border border-violet-500/20 bg-slate-950/60 p-4">
                                                <h3 className="text-sm font-semibold text-slate-200">AIPerf public dataset</h3>
                                                <p className="mt-1 text-[11px] text-slate-500">
                                                    AIPerf downloads and caches this corpus when the task starts. Weka replay supports duration, but not source start/end or scale factor.
                                                </p>
                                                <div className="mt-4 grid gap-4 sm:grid-cols-2">
                                                    <div>
                                                        <Label htmlFor="simulation-public-duration">Duration (seconds)</Label>
                                                        <Input id="simulation-public-duration" type="number" min="1" step="1" value={form.durationSeconds} onChange={(event) => updateDuration(event.target.value)} />
                                                    </div>
                                                    <div>
                                                        <Label htmlFor="simulation-public-scale">Scale factor</Label>
                                                        <Input id="simulation-public-scale" type="number" value="1" disabled />
                                                    </div>
                                                </div>
                                            </div>
                                        )}
                                        {selectedDataset?.downloaded && !isPublicDataset && (
                                            <div className="rounded-xl border border-violet-500/20 bg-slate-950/60 p-4">
                                                <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                                                    <div>
                                                        <h3 className="text-sm font-semibold text-slate-200">Request Timeline</h3>
                                                        <p className="mt-1 text-[11px] text-slate-500">
                                                            {usesDurationRange
                                                                ? 'Drag the end handle below the chart; replay always starts at 0 seconds.'
                                                                : 'Drag either handle below the chart to choose the source replay interval.'}
                                                        </p>
                                                    </div>
                                                    {timeline && (
                                                        <div className="text-right text-[11px] text-slate-400">
                                                            <div><span className="font-semibold text-cyan-300">≈ {formatNumber(selectedTimelineRequests)}</span> selected requests</div>
                                                            <div>{formatNumber(timeline.request_count)} total · {formatBytes(timeline.source_size_bytes)}</div>
                                                        </div>
                                                    )}
                                                </div>
                                                {timelineLoading ? (
                                                    <div className="flex h-64 items-center justify-center gap-2 text-sm text-slate-400">
                                                        <Spinner /> Building request timeline…
                                                    </div>
                                                ) : timelineError ? (
                                                    <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {timelineError}
                                                    </div>
                                                ) : timelinePoints.length > 0 ? (
                                                    <>
                                                        <div className="h-72 w-full">
                                                            <ResponsiveContainer width="100%" height="100%">
                                                                <AreaChart data={timelineChartPoints} margin={{ top: 8, right: 12, left: 0, bottom: 4 }}>
                                                                    <defs>
                                                                        <linearGradient id="simulationRequestDensity" x1="0" y1="0" x2="0" y2="1">
                                                                            <stop offset="5%" stopColor="#22d3ee" stopOpacity={0.55} />
                                                                            <stop offset="95%" stopColor="#22d3ee" stopOpacity={0.04} />
                                                                        </linearGradient>
                                                                    </defs>
                                                                    <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                                    <XAxis
                                                                        dataKey="time_seconds"
                                                                        type="number"
                                                                        domain={timelineChartEnd === null
                                                                            ? ['dataMin', 'dataMax']
                                                                            : [0, timelineChartEnd]}
                                                                        tickFormatter={(value) => `${formatNumber(value)}s`}
                                                                        tick={{ fill: '#64748b', fontSize: 10 }}
                                                                        stroke="#334155"
                                                                    />
                                                                    <YAxis
                                                                        allowDecimals={false}
                                                                        width={48}
                                                                        tick={{ fill: '#64748b', fontSize: 10 }}
                                                                        stroke="#334155"
                                                                    />
                                                                    <Tooltip
                                                                        labelFormatter={(value) => `Trace time ${formatNumber(value)}s`}
                                                                        formatter={(value) => [formatNumber(value), 'Requests']}
                                                                        contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                                    />
                                                                    <Area
                                                                        type="stepAfter"
                                                                        dataKey="request_count"
                                                                        name="Requests"
                                                                        stroke="#22d3ee"
                                                                        fill="url(#simulationRequestDensity)"
                                                                        isAnimationActive={false}
                                                                    />
                                                                    {supportsTraceRange && !usesDurationRange && <Brush
                                                                        dataKey="time_seconds"
                                                                        height={34}
                                                                        stroke="#22d3ee"
                                                                        fill="#0f172a"
                                                                        travellerWidth={10}
                                                                        startIndex={timelineSelection.startIndex}
                                                                        endIndex={timelineSelection.endIndex}
                                                                        onChange={updateTimelineSelection}
                                                                        tickFormatter={(value) => `${formatNumber(value)}s`}
                                                                    />}
                                                                </AreaChart>
                                                            </ResponsiveContainer>
                                                        </div>
                                                        {supportsTraceRange && usesDurationRange && (
                                                            <div className="mt-3 rounded-lg border border-slate-700/70 bg-slate-950/70 px-3 py-3">
                                                                <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                                                                    <span>Fixed start: 0s</span>
                                                                    <span>End: {Math.round(Number(form.traceEndSeconds))}s</span>
                                                                </div>
                                                                <input
                                                                    aria-label="Replay end time"
                                                                    type="range"
                                                                    min="0"
                                                                    max={timelinePoints.length - 1}
                                                                    step="1"
                                                                    value={timelineSelection.endIndex}
                                                                    onChange={(event) => updateTimelineSelection({
                                                                        startIndex: 0,
                                                                        endIndex: Number(event.target.value),
                                                                    })}
                                                                    className="h-2 w-full cursor-pointer accent-cyan-400"
                                                                />
                                                            </div>
                                                        )}
                                                        <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                                                            {supportsTraceRange && <div>
                                                                <div className="text-xs font-medium text-slate-400">Replay start (seconds)</div>
                                                                <div className="mt-2 font-mono text-lg font-semibold text-cyan-300">
                                                                    {Math.round(Number(form.traceStartSeconds))}
                                                                </div>
                                                            </div>}
                                                            {supportsTraceRange && <div>
                                                                <div className="text-xs font-medium text-slate-400">Replay end (seconds)</div>
                                                                <div className="mt-2 font-mono text-lg font-semibold text-cyan-300">
                                                                    {Math.round(Number(form.traceEndSeconds))}
                                                                </div>
                                                            </div>}
                                                            <div>
                                                                <Label htmlFor="simulation-scale">Scale factor</Label>
                                                                <Input
                                                                    id="simulation-scale"
                                                                    type="number"
                                                                    min="0.01"
                                                                    step="0.01"
                                                                    value={form.scaleFactor}
                                                                    disabled={!supportsScaleFactor}
                                                                    onChange={(event) => updateScaleFactor(event.target.value)}
                                                                />
                                                                {!supportsScaleFactor && (
                                                                    <p className="mt-1 text-[11px] text-slate-500">
                                                                        This backend only supports 1x replay for this trace format.
                                                                    </p>
                                                                )}
                                                            </div>
                                                            <div>
                                                                <Label htmlFor="simulation-duration">Duration (seconds)</Label>
                                                                <Input id="simulation-duration" type="number" min="1" step="1" value={form.durationSeconds} onChange={(event) => updateDuration(event.target.value)} />
                                                            </div>
                                                            {form.backend === 'trace-replayer' && (
                                                                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100 sm:col-span-2 lg:col-span-4">
                                                                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                                                                    <p>
                                                                        Trace-Replayer uses an internal warmup to pre-generate and cache local prompt text for the token lengths in the trace; it does not send warmup requests to the model server. This preparation is included in the duration, so the effective request-issuance window may be shorter and the executed requests can differ from the selected Request Timeline.
                                                                    </p>
                                                                </div>
                                                            )}
                                                            {form.backend === 'aiperf' && supportsTraceRange && (
                                                                <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-100 sm:col-span-2 lg:col-span-4">
                                                                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                                                                    <p>
                                                                        AIPerf uses a half-open replay range: start is included, but end is excluded. Requests exactly at the selected end time are not sent, so the executed request count can be lower than the Request Timeline selection.
                                                                    </p>
                                                                </div>
                                                            )}
                                                        </div>
                                                    </>
                                                ) : null}
                                            </div>
                                        )}
                                        <p className="flex items-start gap-2 text-xs leading-relaxed text-violet-200/70">
                                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                            Showing datasets compatible with {selectedBackend?.display_name || displayName(form.backend)} and {scenarioDisplayName(form.scenario)}.
                                        </p>
                                    </div>
                                ) : (
                                    <EmptyState
                                        icon={<FileJson className="h-8 w-8" />}
                                        title="No compatible trace datasets"
                                        message="This backend and scenario combination has no registered dataset."
                                    />
                                )}
                            </div>
                        </section>}

                        {wizardStep === 2 && <section aria-labelledby="load-sla-heading">
                            <h2 id="load-sla-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <Gauge className="h-5 w-5 text-amber-400" /> Load &amp; SLA Parameters
                            </h2>
                            <div className="grid gap-6 lg:grid-cols-2">
                                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4">
                                    <h3 className="mb-3 text-sm font-semibold text-amber-300">Replay Parameters</h3>
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <label className="flex min-h-10 cursor-not-allowed items-center gap-2 text-sm text-slate-300 sm:col-span-2">
                                            <input type="checkbox" checked disabled readOnly className="h-4 w-4 accent-emerald-500" />
                                            Stream responses
                                        </label>
                                    </div>
                                </div>

                                <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4">
                                    <h3 className="mb-3 text-sm font-semibold text-rose-300">SLA Targets</h3>
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <div>
                                            <Label htmlFor="simulation-ttftSlo">TTFT SLO (milliseconds)</Label>
                                            <Input id="simulation-ttftSlo" type="number" min="0" step="1" value={form.ttftSlo} onChange={(event) => update('ttftSlo', event.target.value)} placeholder="Optional" />
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-tpotSlo">TPOT SLO (milliseconds)</Label>
                                            <Input id="simulation-tpotSlo" type="number" min="0" step="1" value={form.tpotSlo} onChange={(event) => update('tpotSlo', event.target.value)} placeholder="Optional" />
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-errorRateSlo">Error Rate SLO (%)</Label>
                                            <Input id="simulation-errorRateSlo" type="number" min="0" max="100" step="0.1" value={form.errorRateSlo} onChange={(event) => update('errorRateSlo', event.target.value)} placeholder="Optional" />
                                        </div>
                                    </div>
                                </div>
                            </div>

                        </section>}

                        {errors.length > 0 && (
                            <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-4">
                                <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-rose-200">
                                    <AlertTriangle className="h-4 w-4" /> Check the simulation configuration
                                </div>
                                <ul className="list-disc space-y-1 pl-5 text-xs text-rose-200/80">
                                    {errors.map((error) => <li key={error}>{error}</li>)}
                                </ul>
                            </div>
                        )}
                    </div>
                    </Modal>

                    <Modal
                        isOpen={isTaskDetailOpen}
                        onClose={closeTaskDetails}
                        title={task?.name || 'Task details'}
                        subtitle={task?.description || undefined}
                        className="max-w-7xl"
                        footer={(
                            <>
                                {task && RUNNING_STATUSES.has(taskStatus) && (
                                    <Button
                                        variant="dangerOutline"
                                        onClick={() => stopTask(task)}
                                        disabled={!STOPPABLE_STATUSES.has(taskStatus)}
                                        isLoading={stopping && stoppingTaskId === taskId}
                                    >
                                        <Square className="h-3.5 w-3.5" /> Stop
                                    </Button>
                                )}
                                {task && !RUNNING_STATUSES.has(taskStatus) && (
                                    <Button variant="secondary" onClick={() => rerunSimulationTask(task)} isLoading={rerunningTaskId === taskId}>
                                        <RefreshCw className="h-3.5 w-3.5" /> Rerun
                                    </Button>
                                )}
                                {task && (
                                    <Button
                                        variant="dangerOutline"
                                        onClick={() => deleteSimulationTask(task)}
                                        disabled={RUNNING_STATUSES.has(taskStatus)}
                                        isLoading={deletingTaskId === taskId}
                                        title={RUNNING_STATUSES.has(taskStatus) ? 'Stop this task before deleting it' : 'Delete task and all backend data'}
                                    >
                                        <Trash2 className="h-3.5 w-3.5" /> Delete
                                    </Button>
                                )}
                                <Button variant="outline" onClick={closeTaskDetails}>Close</Button>
                            </>
                        )}
                    >
                    {!task ? (
                        <EmptyState icon={<Activity className="h-8 w-8" />} title="No task selected" message="Select a task with View to inspect its details." />
                    ) : (
                    <div className="space-y-5">
                        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                            <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-xs">
                                {[
                                    ['Model', task.model_name || '—'],
                                    ['Endpoint', task.endpoint_url || '—'],
                                    ['Backend', `${displayName(taskBackend(task))}${backendVersion ? ` ${backendVersion}` : ''}`],
                                    ['Dataset', taskDataset(task)],
                                    ['Scenario', scenarioDisplayName(task.scenario) || '—'],
                                    ['Created', formatTimestamp(task.created_at)],
                                ].map(([label, value]) => (
                                    <div key={label} className="min-w-0">
                                        <span className="mr-2 text-slate-500">{label}:</span>
                                        <span className="break-all font-semibold text-slate-200">{value}</span>
                                    </div>
                                ))}
                                <div className="ml-auto flex items-center gap-2">
                                    {RUNNING_STATUSES.has(taskStatus) && <Spinner />}
                                    <StatusChip
                                        status={statusForChip}
                                        label={displayName(taskStatus)}
                                        pulse={taskStatus === 'running'}
                                    />
                                </div>
                            </div>
                            <div className="mt-4">
                                <div className="mb-1.5 flex justify-between gap-4 text-[10px] text-slate-400">
                                    <span>{task.progress_message || task.message || displayName(taskStatus)}</span>
                                    <span>{formatNumber(progress, '%')}</span>
                                </div>
                                <div className="h-2 overflow-hidden rounded-full bg-slate-800" role="progressbar" aria-valuenow={progress} aria-valuemin="0" aria-valuemax="100">
                                    <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-cyan-400 transition-all" style={{ width: `${progress}%` }} />
                                </div>
                            </div>
                        </section>

                        <nav className="flex overflow-x-auto border-b border-slate-800" role="tablist" aria-label="Task detail sections">
                            {[
                                ['summary', 'Summary', Info],
                                ['latency', 'Latency', Clock3],
                                ['throughput', 'Throughput', Gauge],
                                ['errors', 'Errors & Logs', AlertTriangle],
                            ]
                                .filter(([key]) => (
                                    taskStatus !== 'running'
                                    || !['latency', 'throughput'].includes(key)
                                ))
                                .map(([key, label, Icon]) => (
                                <button
                                    key={key}
                                    type="button"
                                    role="tab"
                                    aria-selected={detailTab === key}
                                    onClick={() => setDetailTab(key)}
                                    className={`relative flex shrink-0 items-center gap-2 px-5 py-3 text-xs font-semibold transition-colors ${
                                        detailTab === key
                                            ? 'text-cyan-300'
                                            : 'text-slate-500 hover:text-slate-300'
                                    }`}
                                >
                                    {React.createElement(Icon, { className: 'h-3.5 w-3.5' })}
                                    {label}
                                    {key === 'errors' && (task.error_message || Number(failedRequests) > 0) && (
                                        <span className="h-1.5 w-1.5 rounded-full bg-rose-400" />
                                    )}
                                    {detailTab === key && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-cyan-400" />}
                                </button>
                            ))}
                        </nav>

                        {resultWarnings.length > 0 && (
                            <section className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4" aria-label="Result warnings">
                                {resultWarnings.map((warning) => (
                                    <p key={warning} className="flex items-start gap-2 text-xs text-amber-100">
                                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                                        {warning}
                                    </p>
                                ))}
                            </section>
                        )}

                        {detailTab === 'errors' && (taskStatus === 'failed' || task.error_message) && (
                            <section className="rounded-xl border-2 border-rose-500/40 bg-rose-500/10 p-5" aria-labelledby="simulation-failure-heading">
                                <div className="flex items-start gap-3">
                                    <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0 text-rose-400" />
                                    <div className="min-w-0 flex-1">
                                        <h3 id="simulation-failure-heading" className="text-lg font-bold text-rose-200">Task Failed</h3>
                                        <p className="mt-1 text-xs text-rose-200/80">{task.progress_message || 'The simulation encountered an error during execution.'}</p>
                                        <div className="mt-4 rounded-lg border border-rose-500/20 bg-slate-950/80 p-4 font-mono text-[11px] leading-relaxed text-rose-100">
                                            <div><span className="text-slate-500">Error: </span>{task.error_message || 'No error message was returned.'}</div>
                                            <div><span className="text-slate-500">Progress: </span>{task.progress_message || '—'}</div>
                                            <div className="mt-2"><span className="text-slate-500">Created: </span>{formatTimestamp(task.created_at)}</div>
                                            <div><span className="text-slate-500">Started: </span>{formatTimestamp(task.started_at)}</div>
                                            <div><span className="text-slate-500">Failed: </span>{formatTimestamp(task.completed_at)}</div>
                                            <div className="mt-2"><span className="text-slate-500">Scenario / backend: </span>{scenarioDisplayName(task.scenario) || '—'} / {displayName(taskBackend(task))}</div>
                                            <div><span className="text-slate-500">Endpoint / model: </span>{task.endpoint_url || '—'} / {task.model_name || '—'}</div>
                                            <div><span className="text-slate-500">Trace: </span>{trace.path || task.trace_path || '—'} ({trace.format || task.trace_format || 'unknown format'})</div>
                                        </div>
                                    </div>
                                </div>
                            </section>
                        )}

                        {detailTab === 'summary' && <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Task overview">
                            <DetailCard label="Duration" value={formatDuration(task, summary, durationClockMs)} />
                            <DetailCard
                                label="Error Rate"
                                value={formatNumber(errorRate, '%')}
                                accent={errorRateAccent}
                                detail={errorRateSlo === null ? undefined : `SLA ≤ ${formatNumber(errorRateSlo, '%')}`}
                            />
                            <DetailCard label="Total Requests" value={formatCount(displayedTotalRequests)} />
                            <DetailCard label="Total Errors" value={formatCount(displayedFailedRequests)} accent={totalErrorsAccent} />
                        </section>}

                        {detailTab === 'summary' && <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Key performance metrics">
                            <DetailCard label="Average TTFT" value={formatMilliseconds(ttftMean)} accent={ttftAccent} />
                            <DetailCard label="Average TPOT" value={formatMilliseconds(tpotMean)} accent={tpotAccent} />
                            <DetailCard label="Request Throughput" value={formatNumber(requestRate, ' req/s')} />
                            <DetailCard label="Output Token Throughput" value={formatNumber(tokenRate, ' tok/s')} />
                        </section>}

                        {detailTab === 'summary' && <Panel title="Request Processing Timeline">
                            {completionTimeline.length > 0 ? (
                                <>
                                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-blue-400 bg-blue-400/20" />Arrived per interval</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-emerald-400 bg-emerald-400/20" />Successful per interval</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-rose-400 bg-rose-400/20" />Failed per interval</span>
                                        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3 bg-violet-400" />Cumulative completed</span>
                                    </div>
                                    <div className="h-72 w-full">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <ComposedChart data={completionTimeline} margin={{ top: 8, right: 20, left: 0, bottom: 4 }}>
                                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                <XAxis
                                                    dataKey="time_seconds"
                                                    type="number"
                                                    domain={['dataMin', 'dataMax']}
                                                    tickFormatter={(value) => `${formatNumber(value)}s`}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                />
                                                <YAxis
                                                    yAxisId="interval"
                                                    allowDecimals={false}
                                                    width={48}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                />
                                                <YAxis
                                                    yAxisId="cumulative"
                                                    orientation="right"
                                                    allowDecimals={false}
                                                    width={56}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                />
                                                <Tooltip
                                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                                    formatter={(value, name) => [formatNumber(value), name]}
                                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                />
                                                <Area
                                                    yAxisId="interval"
                                                    type="monotone"
                                                    dataKey="arrived_requests"
                                                    name="Arrived requests"
                                                    stroke="#60a5fa"
                                                    strokeWidth={2}
                                                    fill="#60a5fa"
                                                    fillOpacity={0.18}
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                                <Area
                                                    yAxisId="interval"
                                                    type="monotone"
                                                    dataKey="successful_requests"
                                                    name="Successful requests"
                                                    stroke="#34d399"
                                                    strokeWidth={2}
                                                    fill="#34d399"
                                                    fillOpacity={0.18}
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                                <Area
                                                    yAxisId="interval"
                                                    type="monotone"
                                                    dataKey="failed_requests"
                                                    name="Failed requests"
                                                    stroke="#fb7185"
                                                    strokeWidth={2}
                                                    fill="#fb7185"
                                                    fillOpacity={0.18}
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                                <Line
                                                    yAxisId="cumulative"
                                                    type="monotone"
                                                    dataKey="cumulative_completed"
                                                    name="Cumulative completed"
                                                    stroke="#a78bfa"
                                                    strokeWidth={2}
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                            </ComposedChart>
                                        </ResponsiveContainer>
                                    </div>
                                </>
                            ) : (
                                <p className="py-12 text-center text-xs text-slate-500">
                                    {RUNNING_STATUSES.has(taskStatus)
                                        ? 'Request processing data will appear as requests complete.'
                                        : 'No request arrival or completion timestamps are available.'}
                                </p>
                            )}
                        </Panel>}

                        {detailTab === 'throughput' && <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" aria-label="Throughput highlights">
                            <div className="rounded-xl border border-blue-400/20 bg-gradient-to-br from-blue-500/80 to-blue-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-blue-100"><span>Request Throughput</span><Gauge className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(requestRate)}</div><div className="text-xs text-blue-100/80">requests/second</div>
                            </div>
                            <div className="rounded-xl border border-amber-400/20 bg-gradient-to-br from-amber-500/80 to-amber-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-amber-100"><span>Output Token Throughput</span><Activity className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(tokenRate)}</div><div className="text-xs text-amber-100/80">tokens/second</div>
                            </div>
                            <div className="rounded-xl border border-cyan-400/20 bg-gradient-to-br from-cyan-500/80 to-cyan-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-cyan-100"><span>Input Token Throughput</span><Activity className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(inputTokenRate)}</div><div className="text-xs text-cyan-100/80">tokens/second</div>
                            </div>
                            <div className="rounded-xl border border-violet-400/20 bg-gradient-to-br from-violet-500/80 to-violet-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-violet-100"><span>Total Token Throughput</span><Activity className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(totalTokenRate)}</div><div className="text-xs text-violet-100/80">tokens/second</div>
                            </div>
                        </section>}

                        {detailTab === 'throughput' && <Panel title="Throughput over Time">
                            {throughputTimeline.length > 0 ? (
                                <>
                                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-blue-400 bg-blue-400/20" />Request arrival rate</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-cyan-400 bg-cyan-400/20" />Request completion throughput</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-amber-400 bg-amber-400/20" />Token completion throughput</span>
                                    </div>
                                    <div className="h-72 w-full">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <ComposedChart data={throughputTimeline} margin={{ top: 8, right: 20, left: 0, bottom: 4 }}>
                                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                <XAxis dataKey="time_seconds" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(value) => `${formatNumber(value)}s`} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                                <YAxis yAxisId="requests" width={56} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" label={{ value: 'req/s', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }} />
                                                <YAxis yAxisId="tokens" orientation="right" width={64} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" label={{ value: 'tok/s', angle: 90, position: 'insideRight', fill: '#64748b', fontSize: 10 }} />
                                                <Tooltip
                                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                                    formatter={(value, name) => [formatNumber(value, name === 'Token completion throughput' ? ' tok/s' : ' req/s'), name]}
                                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                />
                                                <Area yAxisId="requests" type="monotone" dataKey="request_arrival_rps" name="Request arrival rate" stroke="#60a5fa" strokeWidth={2} fill="#60a5fa" fillOpacity={0.14} dot={false} isAnimationActive={false} />
                                                <Area yAxisId="requests" type="monotone" dataKey="request_completion_rps" name="Request completion throughput" stroke="#22d3ee" strokeWidth={2} fill="#22d3ee" fillOpacity={0.14} dot={false} isAnimationActive={false} />
                                                <Area yAxisId="tokens" type="monotone" dataKey="token_throughput_tps" name="Token completion throughput" stroke="#fbbf24" strokeWidth={2} fill="#fbbf24" fillOpacity={0.12} dot={false} isAnimationActive={false} />
                                            </ComposedChart>
                                        </ResponsiveContainer>
                                    </div>
                                </>
                            ) : <p className="py-12 text-center text-xs text-slate-500">No per-request throughput timestamps are available.</p>}
                        </Panel>}

                        {detailTab === 'throughput' && <Panel title="Goodput over Time">
                            {goodputTimeline.length > 0 ? (
                                <>
                                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-cyan-400 bg-cyan-400/20" />Request completion throughput</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-emerald-400 bg-emerald-400/20" />Goodput</span>
                                        <span>
                                            Successful requests
                                            {ttftSloMs !== null ? ` · TTFT ≤ ${formatNumber(ttftSloMs)} ms` : ''}
                                            {tpotSloMs !== null ? ` · TPOT ≤ ${formatNumber(tpotSloMs)} ms` : ''}
                                        </span>
                                    </div>
                                    <div className="h-72 w-full">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <ComposedChart data={goodputTimeline} margin={{ top: 8, right: 20, left: 0, bottom: 4 }}>
                                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                <XAxis dataKey="time_seconds" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(value) => `${formatNumber(value)}s`} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                                <YAxis width={56} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" label={{ value: 'req/s', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }} />
                                                <Tooltip
                                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                                    formatter={(value, name) => [formatNumber(value, ' req/s'), name]}
                                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                />
                                                <Area type="monotone" dataKey="request_throughput_rps" name="Request completion throughput" stroke="#22d3ee" strokeWidth={2} fill="#22d3ee" fillOpacity={0.1} dot={false} isAnimationActive={false} />
                                                <Area type="monotone" dataKey="goodput_rps" name="Goodput" stroke="#34d399" strokeWidth={2} fill="#34d399" fillOpacity={0.2} dot={false} isAnimationActive={false} />
                                            </ComposedChart>
                                        </ResponsiveContainer>
                                    </div>
                                </>
                            ) : <p className="py-12 text-center text-xs text-slate-500">No per-request goodput timestamps are available.</p>}
                        </Panel>}

                        {detailTab === 'latency' && <section className="grid gap-3 md:grid-cols-2" aria-label="Latency highlights">
                            <div className="rounded-xl border border-violet-400/20 bg-gradient-to-br from-violet-500/80 to-violet-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-violet-100"><span>Avg TTFT</span><Clock3 className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatMilliseconds(ttftMean)}</div>
                            </div>
                            <div className="rounded-xl border border-emerald-400/20 bg-gradient-to-br from-emerald-500/80 to-emerald-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-emerald-100"><span>Avg TPOT</span><Activity className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatMilliseconds(tpotMean)}</div>
                            </div>
                        </section>}

                        {detailTab === 'latency' && <Panel title="Latency under Load">
                            {latencyTimeline.length > 0 ? (
                                <>
                                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-blue-400 bg-blue-400/20" />Request arrival rate</span>
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-amber-400 bg-amber-400/20" />Average latency</span>
                                        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3 bg-rose-400" />P95 latency</span>
                                    </div>
                                    <div className="h-72 w-full">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <ComposedChart data={latencyTimeline} margin={{ top: 8, right: 20, left: 0, bottom: 4 }}>
                                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                <XAxis
                                                    dataKey="time_seconds"
                                                    type="number"
                                                    domain={['dataMin', 'dataMax']}
                                                    tickFormatter={(value) => `${formatNumber(value)}s`}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                />
                                                <YAxis
                                                    yAxisId="pressure"
                                                    width={48}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                    label={{ value: 'req/s', angle: -90, position: 'insideLeft', fill: '#64748b', fontSize: 10 }}
                                                />
                                                <YAxis
                                                    yAxisId="latency"
                                                    orientation="right"
                                                    width={60}
                                                    tick={{ fill: '#64748b', fontSize: 10 }}
                                                    stroke="#334155"
                                                    label={{ value: 'ms', angle: 90, position: 'insideRight', fill: '#64748b', fontSize: 10 }}
                                                />
                                                <Tooltip
                                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                                    formatter={(value, name) => [name.includes('latency') ? formatMilliseconds(value) : formatNumber(value, ' req/s'), name]}
                                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                />
                                                <Area
                                                    yAxisId="pressure"
                                                    type="monotone"
                                                    dataKey="request_arrival_rps"
                                                    name="Request arrival rate"
                                                    stroke="#60a5fa"
                                                    strokeWidth={2}
                                                    fill="#60a5fa"
                                                    fillOpacity={0.16}
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                                <Area
                                                    yAxisId="latency"
                                                    type="monotone"
                                                    dataKey="average_latency_ms"
                                                    name="Average latency"
                                                    stroke="#fbbf24"
                                                    strokeWidth={2}
                                                    fill="#fbbf24"
                                                    fillOpacity={0.14}
                                                    connectNulls
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                                <Line
                                                    yAxisId="latency"
                                                    type="monotone"
                                                    dataKey="p95_latency_ms"
                                                    name="P95 latency"
                                                    stroke="#fb7185"
                                                    strokeWidth={2}
                                                    connectNulls
                                                    dot={false}
                                                    isAnimationActive={false}
                                                />
                                            </ComposedChart>
                                        </ResponsiveContainer>
                                    </div>
                                </>
                            ) : (
                                <p className="py-12 text-center text-xs text-slate-500">
                                    No per-request latency timestamps are available.
                                </p>
                            )}
                        </Panel>}

                        {detailTab === 'latency' && (
                            <section className="grid gap-5 xl:grid-cols-2">
                                <LatencyMetricTimeline title="TTFT over Time" metric="TTFT" data={ttftTimeline} color="#a78bfa" />
                                <LatencyMetricTimeline title="TPOT over Time" metric="TPOT" data={tpotTimeline} color="#34d399" />
                                <div className="xl:col-span-2">
                                    <LatencyHeatmap title="TTFT by Time and Input Sequence Length" metric="TTFT" data={ttftHeatmap} />
                                </div>
                                <div className="xl:col-span-2">
                                    <LatencyHeatmap title="TPOT by Time and Output Sequence Length" metric="TPOT" data={tpotHeatmap} />
                                </div>
                            </section>
                        )}

                        {detailTab === 'throughput' && <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label="Token and request statistics">
                            <DetailCard label="Successful Requests" value={formatNumber(successfulRequests)} detail={`${formatNumber(successfulRequests)} / ${formatNumber(totalRequests)} successful / total${failedRequests !== null ? ` · ${formatNumber(failedRequests)} failed` : ''}`} />
                            <DetailCard label="Total Output Tokens" value={formatNumber(totalOutputTokens)} detail={averageOutputTokens !== null ? `${formatNumber(averageOutputTokens)} average / successful request` : 'Average unavailable'} />
                            <DetailCard label="Total Input Tokens" value={formatNumber(totalInputTokens)} detail={averageInputTokens !== null ? `${formatNumber(averageInputTokens)} average / successful request` : 'Average unavailable'} />
                        </section>}

                        {detailTab === 'latency' && <section>
                            <Panel title="Latency Distribution">
                                <MetricBars series={[
                                    { label: 'End-to-end', values: latencyDistribution, tone: 'bg-blue-400' },
                                    { label: 'TTFT', values: ttft, tone: 'bg-violet-400' },
                                    { label: 'TPOT', values: tpot, tone: 'bg-emerald-400' },
                                    { label: 'Schedule drift', values: driftDistribution, tone: 'bg-amber-400' },
                                ]} />
                                {timing && <details className="mt-4"><summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-300">Raw timing metrics</summary><div className="mt-2"><JsonBlock value={timing} /></div></details>}
                            </Panel>
                        </section>}

                        {detailTab === 'throughput' && <section>
                            <Panel title="Throughput Metrics">
                                <div className="space-y-3">
                                    {[
                                        ['Request throughput', requestRate, 'req/s', 'bg-blue-400'],
                                        ['Output token throughput', tokenRate, 'tok/s', 'bg-amber-400'],
                                        ['Input token throughput', inputTokenRate, 'tok/s', 'bg-cyan-400'],
                                        ['Total token throughput', totalTokenRate, 'tok/s', 'bg-violet-400'],
                                        ['Effective concurrency', effectiveConcurrency, 'requests', 'bg-fuchsia-400'],
                                        ['Error rate', errorRate, '%', errorRateAccent === 'text-rose-300' ? 'bg-rose-400' : 'bg-emerald-400'],
                                    ].map(([label, value, unit, tone]) => (
                                        <div key={label} className="grid grid-cols-[8rem_1fr_auto] items-center gap-3 text-[11px]">
                                            <span className="text-slate-400">{label}</span>
                                            <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                                                <div className={`h-full rounded-full ${tone}`} style={{ width: value === null ? '0%' : `${Math.max(3, Math.min(100, unit === '%' ? value : 65))}%` }} />
                                            </div>
                                            <span className={`min-w-20 text-right font-mono ${label === 'Error rate' ? errorRateAccent : 'text-slate-300'}`}>{formatNumber(value, ` ${unit}`)}</span>
                                        </div>
                                    ))}
                                </div>
                            </Panel>
                        </section>}

                        {detailTab === 'throughput' && <Panel title="Detailed Results">
                            <div className="overflow-x-auto">
                                <table className="w-full min-w-[950px] text-left text-xs">
                                    <thead><tr className="border-b border-slate-700 text-slate-500">
                                        {['Configuration / Backend', 'Requests', 'Req/s', 'Tokens/s', 'Error Rate', 'Input Tokens', 'Output Tokens', 'Total Tokens'].map((heading) => <th key={heading} className="pb-3 pr-5 font-semibold">{heading}</th>)}
                                    </tr></thead>
                                    <tbody><tr className="text-slate-300">
                                        <td className="py-3 pr-5 font-semibold">{scenarioDisplayName(task.scenario)} · {displayName(taskBackend(task))}{backendVersion ? ` ${backendVersion}` : ''}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(totalRequests)}</td>
                                        {[requestRate, tokenRate].map((value, index) => <td key={index} className="py-3 pr-5 font-mono">{formatNumber(value)}</td>)}
                                        <td className={`py-3 pr-5 font-mono ${errorRateAccent}`}>{formatNumber(errorRate, '%')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(totalInputTokens)}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(totalOutputTokens)}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(totalTokens)}</td>
                                    </tr></tbody>
                                </table>
                            </div>
                        </Panel>}

                        {detailTab === 'latency' && <section className="grid gap-5 lg:grid-cols-2">
                            <StatisticsPanel title="TTFT Statistics" values={ttft} />
                            <StatisticsPanel title="TPOT Statistics" values={tpot} />
                        </section>}

                        {detailTab === 'summary' && <Panel title="Task Configuration">
                            <div className="grid gap-4 xl:grid-cols-2">
                                <ConfigurationGroup title="Endpoint" items={[
                                    ['Endpoint mode', task.endpoint_mode ? displayName(task.endpoint_mode) : 'External'],
                                    ...(String(task.endpoint_mode).toLowerCase() === 'deployment' ? [
                                        ['Cluster', task.endpoint_cluster_name],
                                        ['Deployment', task.endpoint_deployment_name],
                                    ] : []),
                                    ['Endpoint', task.endpoint_url],
                                    ['Model', task.model_name],
                                    ['Streaming', task.simulation?.stream === undefined ? null : task.simulation.stream ? 'Enabled' : 'Disabled'],
                                ]} />
                                <ConfigurationGroup title="Replay Workload" items={[
                                    ['Scenario', scenarioDisplayName(task.scenario)],
                                    ['Dataset', taskDataset(task)],
                                    ['Trace path', trace.path || task.trace_path],
                                    ['Trace format', trace.format || task.trace_format],
                                    ['Replay range', replayEndSeconds !== null
                                        ? `${formatNumber(replayStartSeconds)}–${formatNumber(replayEndSeconds)} source seconds`
                                        : null],
                                    ['Duration', task.simulation?.duration_seconds !== undefined ? `${task.simulation.duration_seconds} seconds` : null],
                                    ['Scale factor', trace.synthesis_speedup_ratio ?? task.scale_factor],
                                ]} />
                                <ConfigurationGroup title="Backend Runtime" items={[
                                    ['Backend', displayName(taskBackend(task))],
                                    ['Backend version', backendVersion],
                                    ['Timeout', trace.timeout_seconds !== undefined ? `${trace.timeout_seconds} seconds` : null],
                                    ['Grace period', task.simulation?.grace_period_seconds !== undefined ? `${task.simulation.grace_period_seconds} seconds` : null],
                                    ['Tokenizer', tokenizer],
                                ]} />
                                <ConfigurationGroup title="SLA Targets" items={[
                                    ['TTFT', ttftSloMs === null ? 'Not set' : `${formatNumber(ttftSloMs)} ms`],
                                    ['TPOT', tpotSloMs === null ? 'Not set' : `${formatNumber(tpotSloMs)} ms`],
                                    ['Error rate', errorRateSlo === null ? 'Not set' : `${formatNumber(errorRateSlo)}%`],
                                ]} />
                                {backendOptionEntries.length > 0 && (
                                    <ConfigurationGroup title="Advanced Backend Options" items={backendOptionEntries.map(
                                        ([key, value]) => [backendOptionLabel(key), backendOptionValue(key, value)]
                                    )} />
                                )}
                            </div>
                        </Panel>}

                        {detailTab === 'errors' && <Panel title="Errors over Time">
                            {errorTimeline.length > 0 ? (
                                <>
                                    <div className="mb-3 flex flex-wrap gap-4 text-[10px] text-slate-400">
                                        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 border-t-2 border-rose-400 bg-rose-400/20" />Failed requests</span>
                                        <span className="flex items-center gap-1.5"><span className="h-0.5 w-3 bg-amber-400" />Error rate</span>
                                    </div>
                                    <div className="h-48 w-full">
                                        <ResponsiveContainer width="100%" height="100%">
                                            <ComposedChart data={errorTimeline} margin={{ top: 8, right: 20, left: 0, bottom: 4 }}>
                                                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" vertical={false} />
                                                <XAxis dataKey="time_seconds" type="number" domain={['dataMin', 'dataMax']} tickFormatter={(value) => `${formatNumber(value)}s`} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                                <YAxis yAxisId="failures" allowDecimals={false} width={48} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                                <YAxis yAxisId="rate" orientation="right" domain={[0, 'auto']} width={56} tickFormatter={(value) => `${formatNumber(value)}%`} tick={{ fill: '#64748b', fontSize: 10 }} stroke="#334155" />
                                                <Tooltip
                                                    labelFormatter={(value) => `Elapsed ${formatNumber(value)}s`}
                                                    formatter={(value, name) => [formatNumber(value, name === 'Error rate' ? '%' : ''), name]}
                                                    contentStyle={{ background: '#020617', border: '1px solid #334155', borderRadius: 8, fontSize: 11 }}
                                                />
                                                <Area yAxisId="failures" type="monotone" dataKey="failed_requests" name="Failed requests" stroke="#fb7185" strokeWidth={2} fill="#fb7185" fillOpacity={0.18} dot={false} isAnimationActive={false} />
                                                <Line yAxisId="rate" type="monotone" dataKey="error_rate_percent" name="Error rate" stroke="#fbbf24" strokeWidth={2} dot={false} isAnimationActive={false} />
                                            </ComposedChart>
                                        </ResponsiveContainer>
                                    </div>
                                </>
                            ) : <p className="py-12 text-center text-xs text-slate-500">No per-request error timestamps are available.</p>}
                        </Panel>}

                        {detailTab === 'errors' && (
                            <Panel title="Error Summary">
                                <dl className="grid gap-4 text-xs sm:grid-cols-3">
                                    <div>
                                        <dt className="text-slate-500">Failed requests</dt>
                                        <dd className={`mt-1 text-xl font-bold ${Number(failedRequests) > 0 ? 'text-rose-300' : 'text-emerald-300'}`}>
                                            {formatNumber(failedRequests)}
                                        </dd>
                                    </div>
                                    <div>
                                        <dt className="text-slate-500">Task error</dt>
                                        <dd className="mt-1 text-slate-200">{task.error_message || 'None'}</dd>
                                    </div>
                                    <div>
                                        <dt className="text-slate-500">Final state</dt>
                                        <dd className="mt-1">
                                            <StatusChip
                                                status={statusForChip}
                                                label={displayName(taskStatus)}
                                                pulse={taskStatus === 'running'}
                                            />
                                        </dd>
                                    </div>
                                </dl>
                            </Panel>
                        )}

                        {detailTab === 'errors' && (
                            <Panel title="Errors by Type">
                                {statusCodeBreakdown.length > 0 ? (
                                    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                                        {statusCodeBreakdown.map((item) => {
                                            const statusCode = item.status_code ?? null;
                                            return (
                                                <button
                                                    type="button"
                                                    key={statusCode ?? 'unknown'}
                                                    onClick={() => void openResponseCodeIssues(statusCode)}
                                                    className="rounded-lg border border-slate-800 bg-slate-950/40 p-4 text-left transition-colors hover:border-rose-500/50 hover:bg-rose-500/5 focus:outline-none focus:ring-2 focus:ring-rose-500/40"
                                                >
                                                    <div className="flex items-start justify-between gap-4">
                                                        <div>
                                                            <div className="font-mono text-sm font-bold text-rose-300">
                                                                {statusCode === null ? 'Client / transport' : `HTTP ${statusCode}`}
                                                            </div>
                                                            <div className="mt-1 text-[10px] text-slate-500">
                                                                {formatCount(item.count)} requests · {formatNumber(item.percentage, '%')} of errors
                                                            </div>
                                                        </div>
                                                        <div className="rounded-md bg-rose-500/10 px-2 py-1 font-mono text-xs font-semibold text-rose-300">
                                                            {formatCount(item.count)}
                                                        </div>
                                                    </div>
                                                    <p className="mt-3 text-xs leading-relaxed text-slate-400">
                                                        {responseStatusGuidance(statusCode)}
                                                    </p>
                                                    <p className="mt-3 text-[10px] font-semibold text-rose-300">
                                                        View request issues
                                                    </p>
                                                </button>
                                            );
                                        })}
                                    </div>
                                ) : (
                                    <p className="text-xs text-slate-500">
                                        No failed request details are available.
                                    </p>
                                )}
                            </Panel>
                        )}

                        {detailTab === 'errors' && <Panel title="Task Log">
                            {taskLogs.length > 0 ? (
                                <div ref={taskLogRef} className="max-h-72 overflow-auto rounded-lg border border-slate-800 bg-slate-950/70 p-3 font-mono text-[10px] leading-relaxed text-slate-400">
                                    {taskLogs.map((line, index) => <div key={`${index}-${typeof line === 'string' ? line : JSON.stringify(line)}`}>{typeof line === 'string' ? line : JSON.stringify(line)}</div>)}
                                </div>
                            ) : <p className="text-xs text-slate-500">No task log entries are available yet.</p>}
                        </Panel>}

                        {detailTab === 'errors' && <Panel title="Artifacts">
                            {artifacts.length ? (
                                <>
                                    {artifactDownloadError && <p role="alert" className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">{artifactDownloadError}</p>}
                                    <ul className="grid gap-2 md:grid-cols-2">
                                        {artifacts.map((artifact, index) => (
                                            <li key={`${artifact.kind || artifact.name}-${index}`} className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/40 p-3">
                                                <div className="min-w-0">
                                                    <div className="flex items-center gap-2 text-xs font-semibold text-slate-200"><FileJson className="h-3.5 w-3.5 shrink-0 text-cyan-400" />{displayName(artifact.kind || artifact.name || `Artifact ${index + 1}`)}</div>
                                                    {artifact.media_type && <p className="mt-1 text-[10px] text-slate-600">{artifact.media_type}</p>}
                                                </div>
                                                <Button variant="secondary" size="sm" onClick={() => downloadArtifact(artifact)} disabled={downloadingArtifact === artifact.kind}>
                                                    <Download className="h-3.5 w-3.5" />
                                                    {downloadingArtifact === artifact.kind ? 'Downloading…' : 'Download'}
                                                </Button>
                                            </li>
                                        ))}
                                    </ul>
                                </>
                            ) : <p className="text-xs text-slate-500">{TERMINAL_STATUSES.has(taskStatus) ? 'No artifacts were returned.' : 'Artifacts will appear when the backend produces them.'}</p>}
                            <div className="mt-4 space-y-2 border-t border-slate-800 pt-4">
                                <details><summary className="cursor-pointer text-xs font-semibold text-slate-400 hover:text-slate-200">Raw backend metrics</summary><div className="mt-3"><JsonBlock value={backendMetrics} /></div></details>
                                <details><summary className="cursor-pointer text-xs font-semibold text-slate-400 hover:text-slate-200">Raw normalized result</summary><div className="mt-3"><JsonBlock value={result} /></div></details>
                            </div>
                        </Panel>}
                    </div>
                    )}
                    </Modal>

                    <Modal
                        isOpen={selectedResponseCode !== undefined}
                        onClose={closeResponseCodeIssues}
                        title={selectedResponseCode === null
                            ? 'Client / transport request issues'
                            : `HTTP ${selectedResponseCode} request issues`}
                        subtitle={`${formatCount(responseCodeIssueTotal)} matching failed requests`}
                        size="xl"
                    >
                        {responseCodeIssuesLoading ? (
                            <div className="flex justify-center py-12"><Spinner /></div>
                        ) : responseCodeIssuesError ? (
                            <div role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                {responseCodeIssuesError}
                            </div>
                        ) : responseCodeIssues.length > 0 ? (
                            <>
                                <div className="overflow-x-auto rounded-lg border border-slate-800">
                                    <table className="w-full min-w-[760px] text-left text-xs">
                                    <thead className="bg-slate-950/80 text-[10px] uppercase tracking-wide text-slate-500">
                                        <tr>
                                            <th className="px-3 py-2">Request</th>
                                            <th className="px-3 py-2">Start</th>
                                            <th className="px-3 py-2">Latency</th>
                                            <th className="px-3 py-2">Input / Output</th>
                                            <th className="px-3 py-2">Issue</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-800">
                                        {responseCodeIssues.map((issue) => (
                                            <tr key={`${issue.request_number}-${issue.request_id || ''}`} className="bg-slate-950/30 align-top">
                                                <td className="px-3 py-3 font-mono text-slate-300">
                                                    {issue.request_id || `#${issue.request_number}`}
                                                </td>
                                                <td className="px-3 py-3 font-mono text-slate-400">
                                                    {issue.started_at_seconds == null ? '—' : `${formatNumber(issue.started_at_seconds)}s`}
                                                </td>
                                                <td className="px-3 py-3 font-mono text-slate-400">
                                                    {issue.latency_ms == null ? '—' : `${formatMilliseconds(issue.latency_ms)}`}
                                                </td>
                                                <td className="px-3 py-3 font-mono text-slate-400">
                                                    {issue.input_tokens == null ? '—' : formatCount(issue.input_tokens)}
                                                    {' / '}
                                                    {issue.output_tokens == null ? '—' : formatCount(issue.output_tokens)}
                                                </td>
                                                <td className="max-w-md whitespace-pre-wrap break-words px-3 py-3 text-rose-200">
                                                    {issue.error || responseStatusGuidance(issue.status_code)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                    </table>
                                </div>
                                <div className="mt-4 flex items-center justify-between gap-3">
                                    <p className="text-[10px] text-slate-500">
                                        {formatCount(responseCodeIssuePage * RESPONSE_CODE_ISSUE_PAGE_SIZE + 1)}
                                        {'–'}
                                        {formatCount(Math.min(
                                            responseCodeIssueTotal,
                                            responseCodeIssuePage * RESPONSE_CODE_ISSUE_PAGE_SIZE
                                                + responseCodeIssues.length
                                        ))}
                                        {' of '}
                                        {formatCount(responseCodeIssueTotal)}
                                    </p>
                                    <div className="flex gap-2">
                                        <button
                                            type="button"
                                            disabled={responseCodeIssuePage === 0}
                                            onClick={() => void openResponseCodeIssues(
                                                selectedResponseCode,
                                                responseCodeIssuePage - 1
                                            )}
                                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                            <ChevronLeft className="h-3.5 w-3.5" /> Previous
                                        </button>
                                        <button
                                            type="button"
                                            disabled={(responseCodeIssuePage + 1) * RESPONSE_CODE_ISSUE_PAGE_SIZE >= responseCodeIssueTotal}
                                            onClick={() => void openResponseCodeIssues(
                                                selectedResponseCode,
                                                responseCodeIssuePage + 1
                                            )}
                                            className="inline-flex items-center gap-1 rounded-md border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-40"
                                        >
                                            Next <ChevronRight className="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                </div>
                            </>
                        ) : (
                            <p className="py-12 text-center text-xs text-slate-500">
                                No matching per-request issue records are available.
                            </p>
                        )}
                    </Modal>
                </div>
        </ModulePage>
    );
}
