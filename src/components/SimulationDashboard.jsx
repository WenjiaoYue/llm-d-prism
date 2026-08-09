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
import {
    Activity,
    AlertTriangle,
    Box,
    CheckCircle2,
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
} from 'lucide-react';
import {
    Badge,
    Button,
    EmptyState,
    Input,
    Label,
    Modal,
    PageHeader,
    Panel,
    Select,
    Spinner,
    StatCard,
    StatusChip,
    Textarea,
    ToggleGroup,
} from './ui';
import { MultiSelectDropdown } from './common';

const FALLBACK_SCENARIOS = [
    { value: 'chat', label: 'Chat' },
    { value: 'api-calling', label: 'API calling' },
    { value: 'coding', label: 'Coding' },
];
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'stopped']);
const RUNNING_STATUSES = new Set(['queued', 'pending', 'running', 'stopping', 'cancelling']);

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
        if (typeof item === 'string') return { value: item, label: item };
        const value = item.value || item.id || item.name || item.slug || item.label;
        return { ...item, value, label: item.label || item.display_name || item.name || value };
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
    if (normalized === 'running') return 'active';
    if (['queued', 'pending', 'stopping', 'cancelling'].includes(normalized)) return 'pending';
    return normalized || 'inactive';
}

function taskMetrics(task) {
    const summary = task?.result?.summary || task?.summary || {};
    return {
        requests: numberAt(summary, ['total_requests', 'requests_total', 'request_count']),
        requestRate: numberAt(summary, ['request_throughput.avg', 'throughput_rps', 'requests_per_second']),
        tokenRate: numberAt(summary, ['output_token_throughput.avg', 'throughput_tps', 'tokens_per_second']),
        latency: numberAt(summary, ['latency.p90_ms', 'latency.mean_ms', 'request_latency.p90_ms', 'request_latency.avg', 'e2e_p90_ms']),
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

function formatDuration(task, summary) {
    const reported = numberAt(summary, ['duration_seconds', 'benchmark_duration.avg', 'duration']);
    if (reported !== null) return formatNumber(reported, ' s');
    if (!task?.started_at) return '—';
    const end = task.completed_at ? new Date(task.completed_at) : new Date();
    const start = new Date(task.started_at);
    const seconds = (end.getTime() - start.getTime()) / 1000;
    return Number.isFinite(seconds) && seconds >= 0 ? formatNumber(seconds, ' s') : '—';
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
                    <span className="min-w-16 text-right font-mono text-slate-300">{formatNumber(row.value, ' ms')}</span>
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
                            <dd className="font-mono font-semibold text-slate-200">{formatNumber(value, ' ms')}</dd>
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

export default function SimulationDashboard({ onNavigateBack, onToggleMobileNav }) {
    const [backends, setBackends] = useState([]);
    const [scenarios, setScenarios] = useState(FALLBACK_SCENARIOS);
    const [datasets, setDatasets] = useState([]);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState('');
    const [errors, setErrors] = useState([]);
    const [actionError, setActionError] = useState('');
    const [datasetDownloadError, setDatasetDownloadError] = useState('');
    const [downloading, setDownloading] = useState(false);
    const [submitting, setSubmitting] = useState(false);
    const [stopping, setStopping] = useState(false);
    const [deletingTaskId, setDeletingTaskId] = useState('');
    const [tasks, setTasks] = useState([]);
    const [total, setTotal] = useState(0);
    const [counts, setCounts] = useState({ running: 0, completed: 0, failed: 0, cancelled: 0 });
    const [listLoading, setListLoading] = useState(true);
    const [statusFilter, setStatusFilter] = useState('');
    const [scenarioFilter, setScenarioFilter] = useState('');
    const [searchInput, setSearchInput] = useState('');
    const [search, setSearch] = useState('');
    const [isNewTaskOpen, setIsNewTaskOpen] = useState(false);
    const [isTaskDetailOpen, setIsTaskDetailOpen] = useState(false);
    const [task, setTask] = useState(null);
    const selectedTaskIdRef = useRef(null);
    const [form, setForm] = useState({
        scenario: 'chat',
        backend: 'trace-replayer',
        dataset: '',
        tracePath: '',
        traceFormat: '',
        endpointUrl: '',
        modelName: '',
        runName: 'Prism trace simulation',
        description: '',
        durationSeconds: '60',
        scaleFactor: '1',
        tokenizer: '',
        traceTimeoutSeconds: '3600',
        stream: true,
        numProducer: '1',
        channelCapacity: '128',
        threads: '55',
        tokenizerConfig: '',
        ttftSlo: '',
        tpotSlo: '',
        earlyStopErrorThreshold: '',
        randomSeed: '',
    });

    const update = (key, value) => setForm((current) => ({ ...current, [key]: value }));

    const loadTasks = useCallback(async ({ quiet = false } = {}) => {
        if (!quiet) setListLoading(true);
        try {
            const query = new URLSearchParams({ limit: '100' });
            if (statusFilter) query.set('status', statusFilter);
            if (scenarioFilter) query.set('scenario', scenarioFilter);
            if (search) query.set('search', search);
            const payload = await requestJson(`/api/simulation/tasks?${query.toString()}`);
            const nextTasks = arrayFrom(payload, ['tasks', 'items', 'data']);
            setTasks(nextTasks);
            setTotal(Number(payload?.total ?? nextTasks.length));
            setCounts({
                running: Number(payload?.counts?.running ?? nextTasks.filter((item) => RUNNING_STATUSES.has(String(item.status).toLowerCase())).length),
                completed: Number(payload?.counts?.completed ?? nextTasks.filter((item) => item.status === 'completed').length),
                failed: Number(payload?.counts?.failed ?? nextTasks.filter((item) => item.status === 'failed').length),
                cancelled: Number(payload?.counts?.cancelled ?? nextTasks.filter((item) => ['cancelled', 'canceled', 'stopped'].includes(item.status)).length),
            });
        } catch (error) {
            setActionError(`Unable to load simulation tasks: ${error.message}`);
        } finally {
            if (!quiet) setListLoading(false);
        }
    }, [scenarioFilter, search, statusFilter]);

    const loadTaskDetails = useCallback(async (id, { quiet = false, select = true, open = false } = {}) => {
        if (!id) return;
        if (select) selectedTaskIdRef.current = id;
        if (open) setIsTaskDetailOpen(true);
        if (!quiet) setActionError('');
        try {
            const payload = await requestJson(`/api/simulation/tasks/${encodeURIComponent(id)}`);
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
        setTask(item);
        setIsTaskDetailOpen(true);
        void loadTaskDetails(id, { select: false });
    };

    const closeTaskDetails = () => {
        selectedTaskIdRef.current = null;
        setTask(null);
        setIsTaskDetailOpen(false);
    };

    const loadCatalogs = useCallback(async () => {
        setCatalogLoading(true);
        setCatalogError('');
        const results = await Promise.allSettled([
            requestJson('/api/simulation/backends'),
            requestJson('/api/simulation/scenarios'),
            requestJson('/api/simulation/trace-datasets'),
        ]);
        const messages = [];
        if (results[0].status === 'fulfilled') {
            const items = arrayFrom(results[0].value, ['backends', 'items', 'data']);
            setBackends(items);
            setForm((current) => ({
                ...current,
                backend: 'trace-replayer',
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
            setDatasets(arrayFrom(results[2].value, ['presets', 'datasets', 'items', 'data']));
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
        const timeout = window.setTimeout(() => setSearch(searchInput.trim()), 250);
        return () => window.clearTimeout(timeout);
    }, [searchInput]);

    useEffect(() => {
        loadTasks();
    }, [loadTasks]);

    const taskId = task?.id || task?.task_id;
    const taskStatus = String(task?.status || '').toLowerCase();
    const hasActiveTasks = counts.running > 0
        || tasks.some((item) => RUNNING_STATUSES.has(String(item.status || '').toLowerCase()));
    useEffect(() => {
        if (!hasActiveTasks && !RUNNING_STATUSES.has(taskStatus)) return undefined;
        let active = true;
        const poll = async () => {
            if (!active) return;
            await loadTasks({ quiet: true });
            if (taskId) await loadTaskDetails(taskId, { quiet: true, select: false });
        };
        const interval = window.setInterval(poll, 2000);
        return () => {
            active = false;
            window.clearInterval(interval);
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

    const chooseDataset = (value) => {
        setDatasetDownloadError('');
        const dataset = datasets.find((item) => (item.name || item.id || item.value) === value);
        setForm((current) => ({
            ...current,
            dataset: value,
            tracePath: dataset?.downloaded ? (dataset.path || dataset.file_path || '') : '',
            traceFormat: dataset?.trace_format || dataset?.format || current.traceFormat,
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
            const payload = await requestJson('/api/simulation/trace-datasets/download', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ preset: form.dataset, force: selectedDataset?.downloaded === true }),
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

    const validate = () => {
        const next = [];
        if (!form.scenario) next.push('Choose a chat, API calling, or coding scenario.');
        if (!form.backend) next.push('Choose a simulation backend.');
        if (selectedBackend?.available === false) next.push('The selected backend is unavailable.');
        if (!form.dataset) next.push('Choose a trace dataset separately from the scenario.');
        if (form.dataset && selectedDataset?.downloaded !== true) {
            next.push('Download the selected dataset before starting the simulation.');
        } else if (!form.tracePath) {
            next.push('The downloaded dataset path is unavailable.');
        }
        if (!form.endpointUrl.trim()) next.push('Endpoint URL is required.');
        else {
            try {
                const endpoint = new URL(form.endpointUrl);
                if (!['http:', 'https:'].includes(endpoint.protocol)) throw new Error();
            } catch {
                next.push('Endpoint URL must be a valid HTTP or HTTPS URL.');
            }
        }
        if (!form.modelName.trim()) next.push('Model name is required.');
        if (!(Number(form.durationSeconds) >= 1)) next.push('Duration must be at least one second.');
        if (!(Number(form.scaleFactor) > 0)) next.push('Scale factor must be greater than zero.');
        if (form.backend === 'aiperf' && ['bailian_trace', 'baseten_trace'].includes(form.traceFormat) && Number(form.scaleFactor) !== 1) {
            next.push('AIPerf requires a scale factor of 1 for Bailian and Baseten traces.');
        }
        if (
            form.backend === 'trace-replayer'
            && !form.tokenizer.trim()
            && !selectedBackend?.capabilities?.default_tokenizer_configured
        ) {
            next.push('This server has no default tokenizer; provide a tokenizer override.');
        }
        setErrors(next);
        return next.length === 0;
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
                ['ttft_slo', form.ttftSlo],
                ['tpot_slo', form.tpotSlo],
                ['early_stop_error_threshold', form.earlyStopErrorThreshold],
            ].forEach(([key, value]) => {
                if (value !== '') backendOptions[key] = Number(value);
            });
            if (form.tokenizerConfig.trim()) backendOptions.tokenizer_config = form.tokenizerConfig.trim();
        } else if (form.randomSeed !== '') {
            backendOptions.random_seed = Number(form.randomSeed);
        }
        const body = {
            name: form.runName.trim() || `${displayName(form.scenario)} simulation`,
            description: form.description.trim()
                || `${displayName(form.scenario)} scenario using ${form.dataset}. Scenario is a label; dataset selected independently.`,
            scenario: form.scenario,
            backend: form.backend,
            endpoint_url: form.endpointUrl.trim(),
            model_name: form.modelName.trim(),
            trace_dataset: form.dataset,
            trace_path: form.tracePath,
            tokenizer: form.tokenizer.trim() || null,
            duration_seconds: Number(form.durationSeconds),
            scale_factor: Number(form.scaleFactor),
            trace_timeout_seconds: Number(form.traceTimeoutSeconds),
            fixed_schedule: true,
            stream: form.stream,
            backend_options: backendOptions,
        };
        try {
            const payload = await requestJson('/api/simulation/tasks', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const nextTask = unwrapTask(payload);
            const nextId = payload?.task_id || nextTask?.id || nextTask?.task_id;
            const createdTask = { ...nextTask, id: nextTask?.id || nextId, status: nextTask?.status || payload?.status || 'queued' };
            selectedTaskIdRef.current = nextId;
            setTask(createdTask);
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

    const stopTask = async () => {
        if (!taskId) return;
        setStopping(true);
        setActionError('');
        try {
            const payload = await requestJson(`/api/simulation/tasks/${encodeURIComponent(taskId)}/stop`, {
                method: 'POST',
            });
            setTask((current) => ({ ...current, status: payload?.status || 'cancelling', progress_message: 'Cancellation requested' }));
            setTasks((current) => current.map((item) => (
                (item.id || item.task_id) === taskId
                    ? { ...item, status: payload?.status || 'cancelling', progress_message: 'Cancellation requested' }
                    : item
            )));
        } catch (error) {
            setActionError(`Unable to stop simulation: ${error.message}`);
        } finally {
            setStopping(false);
        }
    };

    const deleteSimulationTask = async (item) => {
        const id = item?.id || item?.task_id;
        if (!id) return;
        const status = String(item.status || '').toLowerCase();
        if (RUNNING_STATUSES.has(status)) {
            setActionError('Stop the simulation task before deleting it.');
            return;
        }
        if (!window.confirm(`Delete task "${item.name || id}" and all of its backend data? This cannot be undone.`)) return;
        setDeletingTaskId(id);
        setActionError('');
        try {
            await requestJson(`/api/simulation/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
            setTasks((current) => current.filter((candidate) => (candidate.id || candidate.task_id) !== id));
            if (taskId === id) {
                selectedTaskIdRef.current = null;
                setTask(null);
                setIsTaskDetailOpen(false);
            }
            await loadTasks({ quiet: true });
        } catch (error) {
            setActionError(`Unable to delete simulation task: ${error.message}`);
        } finally {
            setDeletingTaskId('');
        }
    };

    const resultPayload = task?.result || task?.results || task?.output || null;
    const result = Array.isArray(resultPayload) ? resultPayload[0] || null : resultPayload;
    const summary = result?.summary || task?.summary || {};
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
    const totalInputTokens = numberAt(summary, ['total_input_tokens', 'input_tokens_total']);
    const totalOutputTokens = numberAt(summary, ['total_output_tokens', 'output_tokens_total']);
    const successRate = numberAt(summary, ['success_rate'])
        ?? (totalRequests !== null && totalRequests > 0 && successfulRequests !== null
            ? successfulRequests / totalRequests * 100 : null);
    const ttft = summary?.ttft || summary?.time_to_first_token || {};
    const tpot = summary?.tpot || summary?.inter_token_latency || {};
    const latencyDistribution = summary?.latency || summary?.request_latency || {};
    const driftDistribution = summary?.drift || summary?.schedule_drift
        || (drift && Object.values(drift)[0] && typeof Object.values(drift)[0] === 'object' ? Object.values(drift)[0] : drift)
        || {};
    const ttftMean = numberAt(ttft, ['mean_ms', 'avg_ms', 'mean', 'avg']);
    const ttftP99 = numberAt(ttft, ['p99_ms', 'p99']);
    const tpotMean = numberAt(tpot, ['mean_ms', 'avg_ms', 'mean', 'avg']);
    const tpotP99 = numberAt(tpot, ['p99_ms', 'p99']);
    const averageInputTokens = successfulRequests > 0 && totalInputTokens !== null ? totalInputTokens / successfulRequests : null;
    const averageOutputTokens = successfulRequests > 0 && totalOutputTokens !== null ? totalOutputTokens / successfulRequests : null;
    const totalTokens = totalInputTokens !== null || totalOutputTokens !== null
        ? (totalInputTokens || 0) + (totalOutputTokens || 0) : null;
    const backendVersion = result?.backend_version || task?.backend_version
        || backends.find((item) => (item.name || item.id || item.value) === taskBackend(task))?.version;
    const backendOptions = task?.simulation?.backend_options || task?.backend_options || {};
    const trace = task?.prompt?.trace || {};
    const tokenizer = task?.prompt?.dataset?.tokenizer ?? task?.tokenizer;
    const statusForChip = taskStatusChip(taskStatus);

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
        setIsNewTaskOpen(true);
    };

    return (
        <div className="min-h-screen bg-slate-950 text-slate-100">
            <PageHeader
                title="Simulation"
                subtitle="Replay production traces against an OpenAI-compatible inference endpoint"
                badge={<Badge tone="violet">Utility suite</Badge>}
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                actions={
                    <div className="flex items-center gap-2">
                        <Button variant="outline" size="sm" onClick={refreshAll} disabled={catalogLoading || listLoading}>
                            <RefreshCw className="h-3.5 w-3.5" /> Refresh
                        </Button>
                        <Button size="sm" onClick={openNewTask}>
                            <Plus className="h-3.5 w-3.5" /> New Task
                        </Button>
                    </div>
                }
            />

            <div className="w-full space-y-5 px-6 py-6 lg:px-8 lg:pl-28">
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

                <section aria-label="Simulation task summary" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                    <StatCard icon={<Box className="h-4 w-4 text-cyan-400" />} title="Total Tasks" value={formatNumber(total)} />
                    <StatCard icon={<Activity className="h-4 w-4 text-blue-400" />} title="Running" value={formatNumber(counts.running)} />
                    <StatCard icon={<CheckCircle2 className="h-4 w-4 text-emerald-400" />} title="Completed" value={formatNumber(counts.completed)} />
                    <StatCard icon={<AlertTriangle className="h-4 w-4 text-rose-400" />} title="Failed" value={formatNumber(counts.failed)} />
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
                        <div id="simulation-status-filter" className="w-40 shrink-0">
                            <MultiSelectDropdown
                                label="Status"
                                options={['queued', 'running', 'completed', 'failed', 'cancelled']}
                                selected={statusFilter ? new Set([statusFilter]) : new Set()}
                                onChange={(value) => setStatusFilter(value === statusFilter ? '' : value)}
                                formatLabel={displayName}
                            />
                        </div>
                        <div id="simulation-scenario-filter" className="w-40 shrink-0 border-r border-slate-800/40 pr-3">
                            <MultiSelectDropdown
                                label="Scenario"
                                options={scenarios.map((scenario) => scenario.value)}
                                selected={scenarioFilter ? new Set([scenarioFilter]) : new Set()}
                                onChange={(value) => setScenarioFilter(value === scenarioFilter ? '' : value)}
                                formatLabel={(value) => scenarios.find((scenario) => scenario.value === value)?.label || displayName(value)}
                            />
                        </div>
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
                            {(statusFilter || scenarioFilter || searchInput) && (
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => {
                                        setStatusFilter('');
                                        setScenarioFilter('');
                                        setSearchInput('');
                                    }}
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
                                message={statusFilter || scenarioFilter || search ? 'Adjust the filters or create a new task.' : 'Create a task to replay a production trace.'}
                                action={<Button onClick={openNewTask}><Plus className="h-3.5 w-3.5" /> New Task</Button>}
                            />
                        </div>
                    ) : (
                        <div className="flex flex-col gap-2">
                            {tasks.map((item) => {
                                const id = item.id || item.task_id;
                                const status = String(item.status || '').toLowerCase();
                                const metrics = taskMetrics(item);
                                const isSelected = id === taskId;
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
                                        className={`cursor-pointer rounded-lg border p-4 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/50 ${
                                            isSelected
                                                ? 'border-cyan-500/60 bg-cyan-950/15 ring-1 ring-cyan-500/30'
                                                : 'border-slate-800 bg-slate-900 hover:border-slate-700 hover:bg-slate-800/50'
                                        }`}
                                    >
                                        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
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
                                                    <span><span className="text-slate-600">Scenario:</span> {displayName(item.scenario) || '—'}</span>
                                                    <span><span className="text-slate-600">Model:</span> {item.model_name || '—'}</span>
                                                    <span><span className="text-slate-600">Backend:</span> {displayName(taskBackend(item))}</span>
                                                    <span className="max-w-full truncate"><span className="text-slate-600">Dataset:</span> {taskDataset(item)}</span>
                                                    <span><span className="text-slate-600">Created:</span> {item.created_at ? new Date(item.created_at).toLocaleString() : '—'}</span>
                                                </div>
                                            </div>
                                            <div className="grid grid-cols-2 gap-x-5 gap-y-2 text-xs sm:grid-cols-4">
                                                <div><div className="text-slate-600">Requests</div><div className="font-semibold text-slate-300">{formatNumber(metrics.requests)}</div></div>
                                                <div><div className="text-slate-600">Req/s</div><div className="font-semibold text-slate-300">{formatNumber(metrics.requestRate)}</div></div>
                                                <div><div className="text-slate-600">Tok/s</div><div className="font-semibold text-slate-300">{formatNumber(metrics.tokenRate)}</div></div>
                                                <div><div className="text-slate-600">P90 latency</div><div className="font-semibold text-slate-300">{formatNumber(metrics.latency, ' ms')}</div></div>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <Button
                                                    variant="dangerOutline"
                                                    size="sm"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        deleteSimulationTask(item);
                                                    }}
                                                    onKeyDown={(event) => event.stopPropagation()}
                                                    disabled={RUNNING_STATUSES.has(status)}
                                                    isLoading={deletingTaskId === id}
                                                    title={RUNNING_STATUSES.has(status) ? 'Stop this task before deleting it' : 'Delete task and all backend data'}
                                                >
                                                    <Trash2 className="h-3.5 w-3.5" /> Delete
                                                </Button>
                                            </div>
                                        </div>
                                    </article>
                                );
                            })}
                        </div>
                    )}
                </section>

                <div className="space-y-6">
                    <Modal
                        isOpen={isNewTaskOpen}
                        onClose={submitting ? undefined : () => setIsNewTaskOpen(false)}
                        title="New Simulation Task"
                        subtitle="Configure a trace replay against an OpenAI-compatible endpoint."
                        size="xl"
                        closeOnBackdrop={!submitting}
                        closeOnEscape={!submitting}
                        footer={(
                            <>
                                <Button variant="outline" onClick={() => setIsNewTaskOpen(false)} disabled={submitting}>Cancel</Button>
                                <Button
                                    onClick={startTask}
                                    isLoading={submitting}
                                    disabled={selectedDataset?.downloaded !== true}
                                >
                                    <Play className="h-3.5 w-3.5" />
                                    {!form.dataset
                                        ? 'Choose Dataset First'
                                        : selectedDataset?.downloaded !== true
                                            ? 'Download Dataset First'
                                            : 'Create Task'}
                                </Button>
                            </>
                        )}
                    >
                    <div className="mx-auto max-w-4xl space-y-6">
                        {actionError && (
                            <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {actionError}
                            </div>
                        )}
                        <section aria-labelledby="basic-information-heading">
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
                                    Data will be saved under <code className="rounded bg-slate-950/70 px-1.5 py-0.5">~/.llm-d-prism/simulations/&#123;task-id&#125;/</code>
                                </p>
                            </div>
                        </section>

                        <section aria-labelledby="endpoint-configuration-heading">
                            <h2 id="endpoint-configuration-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <Server className="h-5 w-5 text-emerald-400" /> Endpoint Configuration
                            </h2>
                            <div className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-4">
                                <label className="mb-4 flex items-center gap-2 text-sm font-medium text-slate-200">
                                    <input type="radio" checked readOnly className="accent-emerald-500" />
                                    Use Existing Endpoint
                                </label>
                                <div className="grid gap-4 sm:grid-cols-2">
                                    <div>
                                        <Label htmlFor="simulation-backend">Backend</Label>
                                        <Select id="simulation-backend" value="trace-replayer" disabled>
                                            <option value="trace-replayer">Trace-Replayer</option>
                                        </Select>
                                        {selectedBackend && (
                                            <p className="mt-1 text-[10px] text-slate-500">
                                                {selectedBackend.version && `Version ${selectedBackend.version} · `}
                                                {selectedBackend.available === false
                                                    ? selectedBackend.unavailable_reason || 'Unavailable'
                                                    : 'Selected by default; backend switching is temporarily disabled'}
                                            </p>
                                        )}
                                    </div>
                                    <div>
                                        <Label htmlFor="simulation-endpoint">Endpoint URL</Label>
                                        <Input id="simulation-endpoint" type="url" placeholder="http://inference.example:8000" value={form.endpointUrl} onChange={(event) => update('endpointUrl', event.target.value)} />
                                    </div>
                                    <div>
                                        <Label htmlFor="simulation-model">Model</Label>
                                        <Input id="simulation-model" placeholder="meta-llama/Llama-3.1-8B-Instruct" value={form.modelName} onChange={(event) => update('modelName', event.target.value)} />
                                    </div>
                                    <div>
                                        <Label htmlFor="simulation-tokenizer">Tokenizer override <span className="font-normal text-slate-500">(optional when a server default exists)</span></Label>
                                        <Input
                                            id="simulation-tokenizer"
                                            placeholder={selectedBackend?.capabilities?.default_tokenizer_configured
                                                ? 'Optional — using server default'
                                                : '/models/tokenizer'}
                                            value={form.tokenizer}
                                            onChange={(event) => update('tokenizer', event.target.value)}
                                        />
                                    </div>
                                </div>
                            </div>
                        </section>

                        <section aria-labelledby="scenario-configuration-heading">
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
                        </section>

                        <section aria-labelledby="prompt-configuration-heading">
                            <h2 id="prompt-configuration-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <MessageSquareText className="h-5 w-5 text-violet-400" /> Prompt Configuration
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
                                                                {selectedDataset.downloaded ? 'Downloaded' : 'Not downloaded'}
                                                            </Badge>
                                                            {selectedDataset.license && <Badge>{selectedDataset.license}</Badge>}
                                                        </div>
                                                        <p className="mt-1 text-xs text-slate-400">{selectedDataset.description}</p>
                                                        <p className="mt-2 break-all font-mono text-[10px] text-slate-500">
                                                            {form.tracePath || selectedDataset.path}
                                                            {formatBytes(selectedDataset.size_bytes) && ` · ${formatBytes(selectedDataset.size_bytes)}`}
                                                        </p>
                                                    </div>
                                                    <Button className="w-full sm:w-auto" onClick={downloadDataset} isLoading={downloading} variant={selectedDataset.downloaded ? 'secondary' : 'primary'}>
                                                        <Download className="h-3.5 w-3.5" />
                                                        {selectedDataset.downloaded ? 'Download again' : 'Download preset'}
                                                    </Button>
                                                </div>
                                            </div>
                                        )}
                                        <p className="flex items-start gap-2 text-xs leading-relaxed text-violet-200/70">
                                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                            Showing datasets compatible with {selectedBackend?.display_name || displayName(form.backend)} and {displayName(form.scenario)}.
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
                        </section>

                        <section aria-labelledby="load-sla-heading">
                            <h2 id="load-sla-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                                <Gauge className="h-5 w-5 text-amber-400" /> Load &amp; SLA Parameters
                            </h2>
                            <div className="grid gap-6 lg:grid-cols-2">
                                <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4">
                                    <h3 className="mb-3 text-sm font-semibold text-amber-300">Load Parameters</h3>
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <div>
                                            <Label htmlFor="simulation-duration">Duration (seconds)</Label>
                                            <Input id="simulation-duration" type="number" min="1" value={form.durationSeconds} onChange={(event) => update('durationSeconds', event.target.value)} />
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-scale">Scale factor</Label>
                                            <Input id="simulation-scale" type="number" min="0.01" step="0.01" value={form.scaleFactor} onChange={(event) => update('scaleFactor', event.target.value)} />
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-format">Trace format <span className="font-normal text-slate-500">(from dataset)</span></Label>
                                            <Select id="simulation-format" value={form.traceFormat} disabled>
                                                <option value="">Select a dataset first</option>
                                                <option value="mooncake_trace">Mooncake trace</option>
                                                <option value="bailian_trace">Bailian trace</option>
                                                <option value="baseten_trace">Baseten trace</option>
                                            </Select>
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-timeout">Trace timeout (seconds)</Label>
                                            <Input id="simulation-timeout" type="number" min="1" value={form.traceTimeoutSeconds} onChange={(event) => update('traceTimeoutSeconds', event.target.value)} />
                                        </div>
                                        <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm text-slate-300 sm:col-span-2">
                                            <input type="checkbox" checked={form.stream} onChange={(event) => update('stream', event.target.checked)} className="h-4 w-4 accent-emerald-500" />
                                            Stream responses
                                        </label>
                                    </div>
                                </div>

                                <div className="rounded-lg border border-rose-500/20 bg-rose-500/5 p-4">
                                    <h3 className="mb-3 text-sm font-semibold text-rose-300">SLA Targets</h3>
                                    <div className="grid gap-4 sm:grid-cols-2">
                                        <div>
                                            <Label htmlFor="simulation-ttftSlo">TTFT SLO (seconds)</Label>
                                            <Input id="simulation-ttftSlo" type="number" min="0" value={form.ttftSlo} onChange={(event) => update('ttftSlo', event.target.value)} placeholder="Optional" />
                                        </div>
                                        <div>
                                            <Label htmlFor="simulation-tpotSlo">TPOT SLO (seconds)</Label>
                                            <Input id="simulation-tpotSlo" type="number" min="0" value={form.tpotSlo} onChange={(event) => update('tpotSlo', event.target.value)} placeholder="Optional" />
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <details className="mt-5 rounded-lg border border-slate-800 bg-slate-950/30">
                                <summary className="flex cursor-pointer list-none items-center gap-2 rounded-lg px-4 py-3 text-xs font-bold uppercase tracking-wider text-slate-400 hover:text-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50">
                                    <SlidersHorizontal className="h-4 w-4" /> Advanced backend settings
                                </summary>
                                <div className="grid gap-4 border-t border-slate-800 p-4 sm:grid-cols-2 lg:grid-cols-3">
                                    {[
                                        ['numProducer', 'Producers', '1'],
                                        ['channelCapacity', 'Channel capacity', '1'],
                                        ['threads', 'Threads', '1'],
                                        ['earlyStopErrorThreshold', 'Error stop threshold', '0'],
                                    ].map(([key, label, min]) => (
                                        <div key={key}>
                                            <Label htmlFor={`simulation-${key}`}>{label}</Label>
                                            <Input id={`simulation-${key}`} type="number" min={min} value={form[key]} onChange={(event) => update(key, event.target.value)} disabled={form.backend !== 'trace-replayer'} />
                                        </div>
                                    ))}
                                    <div>
                                        <Label htmlFor="simulation-random-seed">Random seed</Label>
                                        <Input id="simulation-random-seed" type="number" placeholder="Optional" value={form.randomSeed} onChange={(event) => update('randomSeed', event.target.value)} disabled={form.backend === 'trace-replayer'} />
                                    </div>
                                    <div className="sm:col-span-2 lg:col-span-3">
                                        <Label htmlFor="simulation-tokenizer-config">Tokenizer config override</Label>
                                        <Input id="simulation-tokenizer-config" placeholder="Optional tokenizer_config.json path" value={form.tokenizerConfig} onChange={(event) => update('tokenizerConfig', event.target.value)} disabled={form.backend !== 'trace-replayer'} />
                                    </div>
                                </div>
                            </details>
                        </section>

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
                        subtitle={taskId ? `Task ${taskId}` : undefined}
                        className="max-w-7xl"
                        footer={(
                            <>
                                {task && RUNNING_STATUSES.has(taskStatus) && (
                                    <Button variant="dangerOutline" onClick={stopTask} isLoading={stopping}>
                                        <Square className="h-3.5 w-3.5" /> Stop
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
                        {(taskStatus === 'failed' || task.error_message) && (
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
                                            <div className="mt-2"><span className="text-slate-500">Scenario / backend: </span>{displayName(task.scenario) || '—'} / {displayName(taskBackend(task))}</div>
                                            <div><span className="text-slate-500">Endpoint / model: </span>{task.endpoint_url || '—'} / {task.model_name || '—'}</div>
                                            <div><span className="text-slate-500">Trace: </span>{trace.path || task.trace_path || '—'} ({trace.format || task.trace_format || 'unknown format'})</div>
                                        </div>
                                    </div>
                                </div>
                            </section>
                        )}

                        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
                            <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-xs">
                                {[
                                    ['Model', task.model_name || '—'],
                                    ['Endpoint', task.endpoint_url || '—'],
                                    ['Backend', `${displayName(taskBackend(task))}${backendVersion ? ` ${backendVersion}` : ''}`],
                                    ['Dataset', taskDataset(task)],
                                ].map(([label, value]) => (
                                    <div key={label} className="min-w-0">
                                        <span className="mr-2 text-slate-500">{label}:</span>
                                        <span className="break-all font-semibold text-slate-200">{value}</span>
                                    </div>
                                ))}
                                <div className="ml-auto flex items-center gap-2">
                                    {RUNNING_STATUSES.has(taskStatus) && <Spinner />}
                                    <StatusChip status={statusForChip} label={displayName(taskStatus)} />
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

                        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Task overview">
                            <DetailCard label="Task Type / Scenario" value={displayName(task.scenario) || '—'} />
                            <DetailCard label="Created" value={formatTimestamp(task.created_at)} />
                            <DetailCard label="Duration" value={formatDuration(task, summary)} accent="text-cyan-300" />
                            <DetailCard label="Success Rate" value={formatNumber(successRate, '%')} accent="text-emerald-300" />
                        </section>

                        <section className="grid gap-3 md:grid-cols-3" aria-label="Performance highlights">
                            <div className="rounded-xl border border-blue-400/20 bg-gradient-to-br from-blue-500/80 to-blue-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-blue-100"><span>Request Throughput</span><Gauge className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(requestRate)}</div><div className="text-xs text-blue-100/80">requests/second</div>
                            </div>
                            <div className="rounded-xl border border-violet-400/20 bg-gradient-to-br from-violet-500/80 to-violet-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-violet-100"><span>Avg TTFT</span><Clock3 className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(ttftMean)}</div><div className="text-xs text-violet-100/80">milliseconds</div>
                            </div>
                            <div className="rounded-xl border border-emerald-400/20 bg-gradient-to-br from-emerald-500/80 to-emerald-700/80 p-5 text-white shadow-lg">
                                <div className="flex items-center justify-between text-xs text-emerald-100"><span>Avg TPOT</span><Activity className="h-5 w-5" /></div>
                                <div className="mt-2 text-3xl font-bold">{formatNumber(tpotMean)}</div><div className="text-xs text-emerald-100/80">milliseconds</div>
                            </div>
                        </section>

                        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" aria-label="Token and request statistics">
                            <DetailCard label="Token Throughput" value={formatNumber(tokenRate, ' tok/s')} accent="text-amber-300" />
                            <DetailCard label="Successful Requests" value={formatNumber(successfulRequests)} detail={`${formatNumber(successfulRequests)} / ${formatNumber(totalRequests)} successful / total${failedRequests !== null ? ` · ${formatNumber(failedRequests)} failed` : ''}`} />
                            <DetailCard label="Total Output Tokens" value={formatNumber(totalOutputTokens)} detail={averageOutputTokens !== null ? `${formatNumber(averageOutputTokens)} average / successful request` : 'Average unavailable'} />
                            <DetailCard label="Total Input Tokens" value={formatNumber(totalInputTokens)} detail={averageInputTokens !== null ? `${formatNumber(averageInputTokens)} average / successful request` : 'Average unavailable'} />
                        </section>

                        <section className="grid gap-5 lg:grid-cols-2">
                            <Panel title="Latency Distribution">
                                <MetricBars series={[
                                    { label: 'End-to-end', values: latencyDistribution, tone: 'bg-blue-400' },
                                    { label: 'TTFT', values: ttft, tone: 'bg-violet-400' },
                                    { label: 'TPOT', values: tpot, tone: 'bg-emerald-400' },
                                    { label: 'Schedule drift', values: driftDistribution, tone: 'bg-amber-400' },
                                ]} />
                            </Panel>
                            <Panel title="Performance Metrics">
                                <div className="space-y-3">
                                    {[
                                        ['Request throughput', requestRate, 'req/s', 'bg-blue-400'],
                                        ['Token throughput', tokenRate, 'tok/s', 'bg-amber-400'],
                                        ['Success rate', successRate, '%', 'bg-emerald-400'],
                                        ['TTFT mean', ttftMean, 'ms', 'bg-violet-400'],
                                        ['TPOT mean', tpotMean, 'ms', 'bg-cyan-400'],
                                    ].map(([label, value, unit, tone]) => (
                                        <div key={label} className="grid grid-cols-[8rem_1fr_auto] items-center gap-3 text-[11px]">
                                            <span className="text-slate-400">{label}</span>
                                            <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                                                <div className={`h-full rounded-full ${tone}`} style={{ width: value === null ? '0%' : `${Math.max(3, Math.min(100, unit === '%' ? value : 65))}%` }} />
                                            </div>
                                            <span className="min-w-20 text-right font-mono text-slate-300">{formatNumber(value, ` ${unit}`)}</span>
                                        </div>
                                    ))}
                                    {timing && <details><summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-300">Raw timing metrics</summary><div className="mt-2"><JsonBlock value={timing} /></div></details>}
                                </div>
                            </Panel>
                        </section>

                        <Panel title="Detailed Results">
                            <div className="overflow-x-auto">
                                <table className="w-full min-w-[950px] text-left text-xs">
                                    <thead><tr className="border-b border-slate-700 text-slate-500">
                                        {['Configuration / Backend', 'Req/s', 'Tokens/s', 'Success Rate', 'TTFT avg', 'TTFT p99', 'TPOT avg', 'TPOT p99', 'Total Tokens'].map((heading) => <th key={heading} className="pb-3 pr-5 font-semibold">{heading}</th>)}
                                    </tr></thead>
                                    <tbody><tr className="text-slate-300">
                                        <td className="py-3 pr-5 font-semibold">{displayName(task.scenario)} · {displayName(taskBackend(task))}{backendVersion ? ` ${backendVersion}` : ''}</td>
                                        {[requestRate, tokenRate].map((value, index) => <td key={index} className="py-3 pr-5 font-mono">{formatNumber(value)}</td>)}
                                        <td className="py-3 pr-5 font-mono">{formatNumber(successRate, '%')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(ttftMean, ' ms')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(ttftP99, ' ms')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(tpotMean, ' ms')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(tpotP99, ' ms')}</td>
                                        <td className="py-3 pr-5 font-mono">{formatNumber(totalTokens)}</td>
                                    </tr></tbody>
                                </table>
                            </div>
                        </Panel>

                        <section className="grid gap-5 lg:grid-cols-2">
                            <StatisticsPanel title="TTFT Statistics" values={ttft} />
                            <StatisticsPanel title="TPOT Statistics" values={tpot} />
                        </section>

                        <Panel title="Task Configuration">
                            <dl className="grid gap-x-8 gap-y-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                                {[
                                    ['Scenario', displayName(task.scenario)],
                                    ['Backend', displayName(taskBackend(task))],
                                    ['Backend version', backendVersion],
                                    ['Endpoint', task.endpoint_url],
                                    ['Model', task.model_name],
                                    ['Trace path', trace.path || task.trace_path],
                                    ['Trace format', trace.format || task.trace_format],
                                    ['Duration', task.simulation?.duration_seconds !== undefined ? `${task.simulation.duration_seconds} seconds` : null],
                                    ['Scale factor', trace.synthesis_speedup_ratio ?? task.scale_factor],
                                    ['Timeout', trace.timeout_seconds !== undefined ? `${trace.timeout_seconds} seconds` : null],
                                    ['Fixed schedule', trace.fixed_schedule === undefined ? null : trace.fixed_schedule ? 'Enabled' : 'Disabled'],
                                    ['Streaming', task.simulation?.stream === undefined ? null : task.simulation.stream ? 'Enabled' : 'Disabled'],
                                    ['Tokenizer', tokenizer || 'Server default'],
                                    ['Warmup', task.simulation?.warmup_enabled === undefined ? null : task.simulation.warmup_enabled ? 'Enabled' : 'Disabled'],
                                    ['Grace period', task.simulation?.grace_period_seconds !== undefined ? `${task.simulation.grace_period_seconds} seconds` : null],
                                ].map(([label, value]) => (
                                    <div key={label}>
                                        <dt className="text-slate-500">{label}</dt>
                                        <dd className="mt-0.5 break-all text-slate-200">{value ?? '—'}</dd>
                                    </div>
                                ))}
                            </dl>
                            <div className="mt-5 border-t border-slate-800 pt-4">
                                <h4 className="mb-3 text-xs font-bold uppercase tracking-wider text-slate-500">Backend Options</h4>
                                {Object.keys(backendOptions).length ? (
                                    <dl className="grid gap-x-8 gap-y-3 text-xs sm:grid-cols-2 lg:grid-cols-3">
                                        {Object.entries(backendOptions).map(([key, value]) => (
                                            <div key={key}><dt className="text-slate-500">{displayName(key)}</dt><dd className="mt-0.5 break-all font-mono text-slate-200">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</dd></div>
                                        ))}
                                    </dl>
                                ) : <p className="text-xs text-slate-500">No backend-specific options were supplied.</p>}
                            </div>
                        </Panel>

                        <Panel title="Artifacts">
                            {artifacts.length ? (
                                <ul className="grid gap-2 md:grid-cols-2">
                                    {artifacts.map((artifact, index) => (
                                        <li key={`${artifact.path || artifact.name}-${index}`} className="rounded-lg border border-slate-800 bg-slate-950/40 p-3">
                                            <div className="flex items-center gap-2 text-xs font-semibold text-slate-200"><FileJson className="h-3.5 w-3.5 text-cyan-400" />{displayName(artifact.kind || artifact.name || `Artifact ${index + 1}`)}</div>
                                            <p className="mt-1 break-all font-mono text-[10px] text-slate-500">{artifact.path || artifact.uri || artifact.url || 'Path unavailable'}</p>
                                            {artifact.media_type && <p className="mt-1 text-[10px] text-slate-600">{artifact.media_type}</p>}
                                        </li>
                                    ))}
                                </ul>
                            ) : <p className="text-xs text-slate-500">{TERMINAL_STATUSES.has(taskStatus) ? 'No artifact paths were returned.' : 'Artifacts will appear when the backend produces them.'}</p>}
                            <div className="mt-4 space-y-2 border-t border-slate-800 pt-4">
                                <details><summary className="cursor-pointer text-xs font-semibold text-slate-400 hover:text-slate-200">Raw backend metrics</summary><div className="mt-3"><JsonBlock value={backendMetrics} /></div></details>
                                <details><summary className="cursor-pointer text-xs font-semibold text-slate-400 hover:text-slate-200">Raw normalized result</summary><div className="mt-3"><JsonBlock value={result} /></div></details>
                            </div>
                        </Panel>

                        <Panel title="Task Log">
                            {Array.isArray(task.logs) && task.logs.length > 0 ? (
                                <div className="max-h-72 overflow-auto rounded-lg border border-slate-800 bg-slate-950/70 p-3 font-mono text-[10px] leading-relaxed text-slate-400">
                                    {task.logs.map((line, index) => <div key={`${index}-${typeof line === 'string' ? line : JSON.stringify(line)}`}>{typeof line === 'string' ? line : JSON.stringify(line)}</div>)}
                                </div>
                            ) : <p className="text-xs text-slate-500">No task log entries are available yet.</p>}
                        </Panel>
                    </div>
                    )}
                    </Modal>
                </div>
            </div>
        </div>
    );
}
