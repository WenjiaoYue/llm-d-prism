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

import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CommandResult, executeCommand, executableAvailability, RunContext } from './process.ts';
import {
    SimulationArtifact, SimulationBackendName, SimulationConfigurationError,
    SimulationResult, SimulationResultParseError, SimulationScenarioName, SimulationTask, TraceFormat,
} from './types.ts';
import { resolveTracePath } from './traces.ts';

type JsonObject = Record<string, unknown>;

const artifact = (kind: string, filePath: string, media_type: string): SimulationArtifact => ({ kind, path: filePath, media_type });
const number = (value: unknown, fallback = 0) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};
const metric = (raw: JsonObject, name: string) => {
    const values = typeof raw[name] === 'object' && raw[name] ? raw[name] as JsonObject : {};
    return {
        mean_ms: number(values.avg ?? values.mean), p50_ms: number(values.p50),
        p90_ms: number(values.p90), p95_ms: number(values.p95), p99_ms: number(values.p99),
        min_ms: number(values.min), max_ms: number(values.max),
    };
};
const average = (raw: JsonObject, name: string) => {
    const value = raw[name];
    const objectValue = typeof value === 'object' && value ? value as JsonObject : null;
    return number(objectValue ? objectValue.avg ?? objectValue.mean : value);
};
const distribution = (values: number[]) => {
    if (!values.length) return null;
    const sorted = [...values].sort((left, right) => left - right);
    const percentile = (value: number) => sorted[Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil(sorted.length * value / 100) - 1),
    )];
    return {
        mean_ms: values.reduce((sum, value) => sum + value, 0) / values.length,
        p50_ms: percentile(50),
        p90_ms: percentile(90),
        p95_ms: percentile(95),
        p99_ms: percentile(99),
        max_ms: sorted[sorted.length - 1],
    };
};

export interface BackendDescriptor {
    name: SimulationBackendName;
    display_name: string;
    api_version: 1;
    available: boolean;
    version: string | null;
    unavailable_reason: string | null;
    scenarios: ScenarioDescriptor[];
    capabilities: Record<string, unknown>;
}

export interface ScenarioDescriptor {
    name: SimulationScenarioName;
    display_name: string;
    description: string;
}

export const SCENARIOS: ScenarioDescriptor[] = [
    { name: 'chat', display_name: 'Chat', description: 'Conversational and general assistant traffic.' },
    { name: 'api-calling', display_name: 'API Calling', description: 'Tool-use, agent, and business API traffic.' },
    { name: 'coding', display_name: 'Coding', description: 'Code generation and software engineering traffic.' },
];

/* eslint-disable no-unused-vars */
export interface Backend {
    descriptor(): BackendDescriptor;
    validate(task: SimulationTask): Promise<void>;
    run(task: SimulationTask, context: RunContext): Promise<SimulationResult>;
}
/* eslint-enable no-unused-vars */

/* eslint-disable no-unused-vars */
abstract class CommandBackend implements Backend {
    abstract name: SimulationBackendName;
    abstract displayName: string;
    abstract executable: string;
    abstract capabilities: Record<string, unknown>;
    abstract traceFormats: TraceFormat[];
    scenarios = SCENARIOS;
    abstract validate(task: SimulationTask): Promise<void>;
    abstract command(task: SimulationTask): Promise<{ args: string[]; timeout: number }>;
    abstract parse(task: SimulationTask, command: CommandResult, version: string | null): Promise<SimulationResult>;
/* eslint-enable no-unused-vars */

    descriptor(): BackendDescriptor {
        return {
            name: this.name, display_name: this.displayName, api_version: 1,
            ...executableAvailability(this.executable), scenarios: this.scenarios,
            capabilities: { ...this.capabilities, trace_formats: this.traceFormats },
        };
    }

    async run(task: SimulationTask, context: RunContext): Promise<SimulationResult> {
        await this.validate(task);
        const availability = this.descriptor();
        if (!availability.available) throw new SimulationConfigurationError(availability.unavailable_reason || 'Backend unavailable');
        const { args, timeout } = await this.command(task);
        const result = await executeCommand(this.executable, args, path.join(task.task_dir, 'artifacts', this.name), timeout, context);
        return this.parse(task, result, availability.version);
    }

    protected commandArtifacts(result: CommandResult) {
        return [
            artifact('stdout', result.stdoutPath, 'text/plain'),
            artifact('stderr', result.stderrPath, 'text/plain'),
        ];
    }
}

class AIPerfBackend extends CommandBackend {
    name = 'aiperf' as const;
    displayName = 'AIPerf';
    executable = process.env.AIPERF_EXECUTABLE || 'aiperf';
    traceFormats: TraceFormat[] = ['mooncake_trace', 'bailian_trace', 'baseten_trace'];
    capabilities = {
        prompt_kinds: ['trace'], arrival_patterns: [], supports_duration: true,
        supports_request_count: false, supports_request_rate: false, supports_streaming: true,
        supports_per_request_results: true, supports_cancellation: true,
    };
    private allowed = new Set(['ui_type', 'random_seed']);

    async validate(task: SimulationTask) {
        const trace = task.prompt.trace;
        const unknown = Object.keys(task.simulation.backend_options).filter((key) => !this.allowed.has(key)).sort();
        if (unknown.length) throw new SimulationConfigurationError(`Unsupported backend options: ${unknown.join(', ')}`);
        if (!trace.fixed_schedule) throw new SimulationConfigurationError('AIPerf Simulation requires fixed-schedule trace replay');
        if (task.simulation.duration_seconds < 1) throw new SimulationConfigurationError('AIPerf Simulation requires duration_seconds of at least 1');
        if (!['mooncake_trace', 'bailian_trace', 'baseten_trace'].includes(trace.format)) {
            throw new SimulationConfigurationError(`Unsupported AIPerf trace format '${trace.format}'`);
        }
        if (trace.timeout_seconds <= 0) throw new SimulationConfigurationError('AIPerf trace_timeout_seconds must be greater than zero');
        if (trace.synthesis_speedup_ratio <= 0) throw new SimulationConfigurationError('AIPerf synthesis_speedup_ratio must be greater than zero');
        if (['bailian_trace', 'baseten_trace'].includes(trace.format) && trace.synthesis_speedup_ratio !== 1) {
            throw new SimulationConfigurationError(`AIPerf ${trace.format} does not support synthesis_speedup_ratio values other than 1.0`);
        }
        await resolveTracePath(trace.path);
    }

    async command(task: SimulationTask) {
        const trace = task.prompt.trace;
        const args = [
            'profile', '--model', task.model_name, '--url', task.endpoint_url,
            '--endpoint-type', trace.format === 'baseten_trace' ? 'completions' : 'chat',
            '--artifact-dir', path.join(task.task_dir, 'artifacts', this.name),
            '--ui-type', String(task.simulation.backend_options.ui_type ?? 'none'),
        ];
        if (task.simulation.stream) args.push('--streaming');
        args.push('--input-file', await resolveTracePath(trace.path), '--custom-dataset-type', trace.format,
            '--fixed-schedule', '--synthesis-speedup-ratio', String(trace.synthesis_speedup_ratio),
            '--benchmark-duration', String(task.simulation.duration_seconds),
            '--benchmark-grace-period', String(task.simulation.grace_period_seconds));
        if (task.prompt.dataset.tokenizer) args.push('--tokenizer', task.prompt.dataset.tokenizer);
        if (task.simulation.backend_options.random_seed !== undefined) args.push('--random-seed', String(task.simulation.backend_options.random_seed));
        return { args, timeout: trace.timeout_seconds + task.simulation.grace_period_seconds + 180 };
    }

    async parse(task: SimulationTask, command: CommandResult, version: string | null) {
        const root = path.join(task.task_dir, 'artifacts', this.name);
        const files = await findFiles(root);
        const summaryPath = files.find((item) => path.basename(item) === 'profile_export_aiperf.json');
        if (!summaryPath) throw new SimulationResultParseError('AIPerf did not produce profile_export_aiperf.json');
        const raw = await readObject(summaryPath, 'Invalid AIPerf summary');
        const requestsPath = files.find((item) => path.basename(item) === 'profile_export.jsonl');
        let successful = 0, failed = 0, totalInput = 0, totalOutput = 0;
        if (requestsPath) {
            await visitJsonLines(requestsPath, 'Invalid AIPerf record', (record) => {
                if (record.error) { failed++; return; }
                successful++;
                const metrics = record.metrics as Record<string, { value?: unknown }> || {};
                totalInput += number(metrics.input_sequence_length?.value);
                totalOutput += number(metrics.output_sequence_length?.value);
            });
        }
        let total = successful + failed;
        if (!total) { total = average(raw, 'request_count'); successful = total; }
        const wallTime = (command.completedAt.getTime() - command.startedAt.getTime()) / 1000;
        const artifacts = this.commandArtifacts(command);
        const candidates: [string | undefined, string, string][] = [
            [summaryPath, 'summary', 'application/json'], [requestsPath, 'per_request', 'application/x-ndjson'],
            [files.find((item) => path.basename(item) === 'profile_export_aiperf.csv'), 'summary_csv', 'text/csv'],
            [files.find((item) => path.basename(item) === 'inputs.json'), 'inputs', 'application/json'],
            [files.find((item) => path.basename(item) === 'aiperf.log'), 'tool_log', 'text/plain'],
        ];
        for (const [filePath, kind, media] of candidates) if (filePath) artifacts.push(artifact(kind, filePath, media));
        return {
            run_id: task.id, backend: this.name, backend_version: version,
            summary: {
                total_requests: total, successful_requests: successful, failed_requests: failed,
                success_rate: total ? successful / total * 100 : 0,
                duration_seconds: average(raw, 'benchmark_duration') || wallTime,
                throughput_rps: average(raw, 'request_throughput'),
                throughput_tps: average(raw, 'output_token_throughput'),
                total_input_tokens: totalInput, total_output_tokens: totalOutput,
                latency: metric(raw, 'request_latency'), ttft: metric(raw, 'time_to_first_token'),
                tpot: metric(raw, 'inter_token_latency'),
            }, artifacts, per_request: [], backend_metrics: raw, warnings: [],
        } satisfies SimulationResult;
    }
}

class TraceReplayerBackend extends CommandBackend {
    name = 'trace-replayer' as const;
    displayName = 'Trace-Replayer';
    executable = process.env.TRACE_REPLAYER_EXECUTABLE || 'trace-replayer';
    traceFormats: TraceFormat[] = ['mooncake_trace', 'bailian_trace'];
    capabilities = {
        prompt_kinds: ['trace'], arrival_patterns: [], supports_duration: true,
        supports_request_count: false, supports_request_rate: false, supports_streaming: true,
        supports_per_request_results: true, supports_cancellation: true,
        default_tokenizer_configured: Boolean(process.env.TRACE_REPLAYER_TOKENIZER),
    };
    private allowed = new Set(['tokenizer_config', 'num_producer', 'channel_capacity', 'threads', 'ttft_slo', 'tpot_slo', 'early_stop_error_threshold', 'metric_percentiles']);

    private async tokenizerPaths(task: SimulationTask): Promise<[string, string]> {
        const value = task.prompt.dataset.tokenizer || process.env.TRACE_REPLAYER_TOKENIZER;
        if (!value) {
            throw new SimulationConfigurationError(
                'Trace-Replayer requires a tokenizer override or server-side TRACE_REPLAYER_TOKENIZER',
            );
        }
        const input = path.resolve(value);
        let tokenizer = input;
        const inputStat = await fsp.stat(input).catch(() => null);
        if (inputStat?.isDirectory()) tokenizer = path.join(input, 'tokenizer.json');
        const configured = task.simulation.backend_options.tokenizer_config;
        const config = configured ? path.resolve(String(configured)) : path.join(path.dirname(tokenizer), 'tokenizer_config.json');
        try { if (!(await fsp.stat(tokenizer)).isFile()) throw new Error(); } catch { throw new SimulationConfigurationError(`Trace-Replayer tokenizer.json does not exist: ${tokenizer}`); }
        try { if (!(await fsp.stat(config)).isFile()) throw new Error(); } catch { throw new SimulationConfigurationError(`Trace-Replayer tokenizer_config.json does not exist: ${config}`); }
        return [tokenizer, config];
    }

    async validate(task: SimulationTask) {
        const trace = task.prompt.trace;
        const unknown = Object.keys(task.simulation.backend_options).filter((key) => !this.allowed.has(key)).sort();
        if (unknown.length) throw new SimulationConfigurationError(`Unsupported backend options: ${unknown.join(', ')}`);
        await resolveTracePath(trace.path);
        if (!['mooncake_trace', 'bailian_trace'].includes(trace.format)) throw new SimulationConfigurationError(`Unsupported Trace-Replayer trace format '${trace.format}'`);
        if (!trace.fixed_schedule) throw new SimulationConfigurationError('Trace-Replayer always replays recorded timestamps');
        if (trace.synthesis_speedup_ratio <= 0) throw new SimulationConfigurationError('Trace-Replayer scale factor must be greater than zero');
        if (task.simulation.duration_seconds < 1) throw new SimulationConfigurationError('Trace-Replayer duration_seconds must be at least 1');
        await this.tokenizerPaths(task);
        const percentiles = task.simulation.backend_options.metric_percentiles;
        if (percentiles !== undefined && (!Array.isArray(percentiles) || percentiles.length === 0)) {
            throw new SimulationConfigurationError('metric_percentiles must be a non-empty list');
        }
    }

    async command(task: SimulationTask) {
        const trace = task.prompt.trace;
        const [tokenizer, config] = await this.tokenizerPaths(task);
        const root = path.join(task.task_dir, 'artifacts', this.name);
        const endpoint = /\/v1\/chat\/completions?$/.test(new URL(task.endpoint_url).pathname)
            ? task.endpoint_url : `${task.endpoint_url}/v1/chat/completions`;
        const args = [
            '--tokenizer', tokenizer, '--tokenizer-config', config, '--endpoint', endpoint,
            '--api', 'openai', '--dataset', trace.format === 'bailian_trace' ? 'bailian' : 'mooncake',
            '--dataset-path', await resolveTracePath(trace.path), '--scale-factor', String(trace.synthesis_speedup_ratio),
            '--time-in-secs', String(Math.ceil(task.simulation.duration_seconds)),
            '--output-path', path.join(root, 'requests.jsonl'), '--summary-path', path.join(root, 'summary.json'),
            '--model-name', task.model_name,
        ];
        if (task.simulation.stream) args.push('--stream');
        const flags: Record<string, string> = {
            num_producer: '--num-producer', channel_capacity: '--channel-capacity', threads: '--threads',
            ttft_slo: '--ttft-slo', tpot_slo: '--tpot-slo', early_stop_error_threshold: '--early-stop-error-threshold',
        };
        for (const [option, flag] of Object.entries(flags)) {
            const value = task.simulation.backend_options[option];
            if (value !== undefined) args.push(flag, String(value));
        }
        const percentiles = task.simulation.backend_options.metric_percentiles;
        if (Array.isArray(percentiles)) args.push('--metric-percentile', percentiles.join(','));
        return { args, timeout: Math.ceil(task.simulation.duration_seconds) + task.simulation.grace_period_seconds + 180 };
    }

    async parse(task: SimulationTask, command: CommandResult, version: string | null) {
        const root = path.join(task.task_dir, 'artifacts', this.name);
        const summaryPath = path.join(root, 'summary.json');
        const requestsPath = path.join(root, 'requests.jsonl');
        const raw = await readObject(summaryPath, 'Invalid Trace-Replayer summary');
        let requestCount = 0;
        let totalInputTokens = 0;
        const driftValues: number[] = [];
        try {
            await visitJsonLines(requestsPath, 'Invalid Trace-Replayer request output', (record) => {
                requestCount++;
                totalInputTokens += number(record.input_length);
                const drift = Number(record.s_time_drift);
                if (Number.isFinite(drift)) driftValues.push(drift);
            });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const total = number(raw.requests_total, requestCount);
        const successful = number(raw.requests_success);
        const scheduleDrift = distribution(driftValues);
        const latency = (prefix: string) => ({
            mean_ms: number(raw[`${prefix}_mean_ms`]), p50_ms: number(raw[`${prefix}_p50_ms`]),
            p90_ms: number(raw[`${prefix}_p90_ms`]), p95_ms: number(raw[`${prefix}_p95_ms`]),
            p99_ms: number(raw[`${prefix}_p99_ms`]),
        });
        const artifacts = [...this.commandArtifacts(command), artifact('summary', summaryPath, 'application/json')];
        const requestsExist = await fsp.access(requestsPath).then(() => true, () => false);
        if (requestsExist) artifacts.push(artifact('per_request', requestsPath, 'application/x-ndjson'));
        return {
            run_id: task.id, backend: this.name, backend_version: version,
            summary: {
                total_requests: total, successful_requests: successful, failed_requests: Math.max(0, total - successful),
                success_rate: total ? successful / total * 100 : 0, duration_seconds: number(raw.duration_ms) / 1000,
                throughput_rps: number(raw.throughput_rps), throughput_tps: number(raw.throughput_tps),
                total_input_tokens: totalInputTokens,
                total_output_tokens: number(raw.output_tokens_total),
                latency: latency('e2e'), ttft: latency('ttft'), tpot: latency('tpot'),
                drift: scheduleDrift,
            }, artifacts, per_request: [], backend_metrics: raw, warnings: [],
        } satisfies SimulationResult;
    }
}

async function readObject(filePath: string, label: string): Promise<JsonObject> {
    try {
        const value = JSON.parse(await fsp.readFile(filePath, 'utf8'));
        if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('must be a JSON object');
        return value;
    } catch (error) {
        throw new SimulationResultParseError(`${label}: ${(error as Error).message}`);
    }
}

async function visitJsonLines(
    filePath: string,
    label: string,
    // eslint-disable-next-line no-unused-vars
    visit: (record: Record<string, unknown>) => void,
): Promise<void> {
    const stream = fs.createReadStream(filePath);
    const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let index = 0;
    for await (const line of lines) {
        index++;
        if (!line.trim()) continue;
        try {
            const value = JSON.parse(line);
            if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error('record is not an object');
            visit(value);
        } catch (error) {
            throw new SimulationResultParseError(`${label} at line ${index}: ${(error as Error).message}`);
        }
    }
}

async function findFiles(root: string): Promise<string[]> {
    const files: string[] = [];
    for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
        const child = path.join(root, entry.name);
        if (entry.isDirectory()) files.push(...await findFiles(child));
        else if (entry.isFile()) files.push(child);
    }
    return files.sort();
}

const backendInstances: Record<SimulationBackendName, Backend> = {
    aiperf: new AIPerfBackend(),
    'trace-replayer': new TraceReplayerBackend(),
};

export function getBackend(name: string): Backend {
    const backend = backendInstances[name as SimulationBackendName];
    if (!backend) throw new SimulationConfigurationError(`Unknown simulation backend '${name}'`);
    const descriptor = backend.descriptor();
    if (!descriptor.available) throw new SimulationConfigurationError(`Simulation backend '${name}' is unavailable: ${descriptor.unavailable_reason}`);
    return backend;
}

export function listBackends() {
    return Object.values(backendInstances).map((backend) => backend.descriptor()).sort((a, b) => a.name.localeCompare(b.name));
}

export const backendTestHelpers = { AIPerfBackend, TraceReplayerBackend };
