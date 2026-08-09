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

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { getBackend, listBackends } from './backends.ts';
import { TRACE_PRESETS } from './traces.ts';
import { RunContext } from './process.ts';
import {
    SimulationCancelledError, SimulationConfigurationError, SimulationError, SimulationTask,
} from './types.ts';

const tasks = new Map<string, SimulationTask>();
const controllers = new Map<string, AbortController>();
const runners = new Map<string, Promise<void>>();
const saveQueues = new Map<string, Promise<void>>();
let pendingCreates = 0;
const serviceInstanceId = crypto.randomUUID();
const timestampSchema = z.string().refine((value) => !Number.isNaN(Date.parse(value)), 'Invalid timestamp');

const resultSchema = z.object({
    run_id: z.string(),
    backend: z.enum(['aiperf', 'trace-replayer']),
    backend_version: z.string().nullable(),
    summary: z.record(z.string(), z.unknown()),
    artifacts: z.array(z.object({
        kind: z.string(), path: z.string(), media_type: z.string(),
    })),
    per_request: z.array(z.record(z.string(), z.unknown())),
    backend_metrics: z.record(z.string(), z.unknown()),
    warnings: z.array(z.string()),
});

const taskSchema = z.object({
    id: z.string().regex(/^[0-9a-f]{8}$/),
    name: z.string(),
    description: z.string(),
    scenario: z.enum(['chat', 'api-calling', 'coding']),
    status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
    endpoint_url: z.string(),
    model_name: z.string(),
    simulation: z.object({
        backend: z.enum(['aiperf', 'trace-replayer']),
        backend_options: z.record(z.string(), z.unknown()),
        duration_seconds: z.number(),
        num_requests: z.null(),
        stream: z.boolean(),
        warmup_enabled: z.literal(false),
        grace_period_seconds: z.number(),
    }),
    prompt: z.object({
        type: z.literal('trace'),
        dataset: z.object({
            name: z.string().optional(),
            scenario: z.enum(['chat', 'api-calling', 'coding']).optional(),
            tokenizer: z.string().nullable(),
        }),
        trace: z.object({
            path: z.string(),
            format: z.enum(['mooncake_trace', 'bailian_trace', 'baseten_trace']),
            fixed_schedule: z.boolean(),
            timeout_seconds: z.number(),
            synthesis_speedup_ratio: z.number(),
        }),
    }),
    task_dir: z.string(),
    progress_percent: z.number(),
    progress_message: z.string(),
    logs: z.array(z.string()),
    result: resultSchema.nullable(),
    error_message: z.string().nullable(),
    created_at: timestampSchema,
    started_at: timestampSchema.nullable(),
    completed_at: timestampSchema.nullable(),
    owner_pid: z.number().int().nullable(),
    owner_instance_id: z.string().nullable(),
});

export function taskRoot(): string {
    return path.resolve(process.env.SIMULATION_TASK_ROOT || path.join(os.homedir(), '.llm-d-prism', 'simulations'));
}

export async function saveTask(task: SimulationTask): Promise<void> {
    const previous = saveQueues.get(task.id) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
        await fsp.mkdir(task.task_dir, { recursive: true });
        const target = path.join(task.task_dir, 'task.json');
        const temporary = `${target}.${crypto.randomUUID()}.tmp`;
        try {
            await fsp.writeFile(temporary, JSON.stringify(task, null, 2), { encoding: 'utf8', mode: 0o600 });
            await fsp.rename(temporary, target);
        } finally {
            await fsp.rm(temporary, { force: true });
        }
    });
    saveQueues.set(task.id, operation);
    try {
        await operation;
    } finally {
        if (saveQueues.get(task.id) === operation) saveQueues.delete(task.id);
    }
}

export async function loadTask(id: string): Promise<SimulationTask | null> {
    if (!/^[0-9a-f]{8}$/.test(id)) return null;
    const active = tasks.get(id);
    if (active && runners.has(id)) return active;
    const filePath = path.join(taskRoot(), id, 'task.json');
    let rawTask: unknown;
    try {
        rawTask = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`Unable to load simulation task ${id}:`, error);
        return null;
    }
    const parsed = taskSchema.safeParse(rawTask);
    if (!parsed.success || parsed.data.id !== id || path.resolve(parsed.data.task_dir) !== path.join(taskRoot(), id)) {
        console.error(`Unable to load simulation task ${id}: invalid task data`);
        return null;
    }
    const task = parsed.data as SimulationTask;
    if (['queued', 'running'].includes(task.status) && !runners.has(id)) {
        task.status = 'failed';
        task.progress_message = 'Simulation interrupted by service restart';
        task.error_message = task.owner_instance_id === serviceInstanceId
            ? 'Simulation runner is no longer active'
            : 'Simulation belongs to a previous service instance';
        task.completed_at = new Date().toISOString();
        await saveTask(task);
    }
    tasks.set(id, task);
    return task;
}

export async function listTasks(options: {
    status?: SimulationTask['status'];
    scenario?: SimulationTask['scenario'];
    search?: string;
    limit: number;
}): Promise<{
    tasks: SimulationTask[];
    total: number;
    counts: { running: number; completed: number; failed: number; cancelled: number };
}> {
    let entries: import('node:fs').Dirent[];
    try {
        entries = await fsp.readdir(taskRoot(), { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { tasks: [], total: 0, counts: { running: 0, completed: 0, failed: 0, cancelled: 0 } };
        }
        throw error;
    }
    const loaded = await Promise.all(entries
        .filter((entry) => entry.isDirectory() && /^[0-9a-f]{8}$/.test(entry.name))
        .map((entry) => loadTask(entry.name)));
    const validTasks = loaded.filter((task): task is SimulationTask => task !== null);
    const counts = {
        running: validTasks.filter((task) => ['queued', 'running'].includes(task.status)).length,
        completed: validTasks.filter((task) => task.status === 'completed').length,
        failed: validTasks.filter((task) => task.status === 'failed').length,
        cancelled: validTasks.filter((task) => task.status === 'cancelled').length,
    };
    const search = options.search?.toLowerCase();
    const filtered = validTasks.filter((task) => {
        if (options.status && task.status !== options.status) return false;
        if (options.scenario && task.scenario !== options.scenario) return false;
        return !search || [
            task.id,
            task.name,
            task.description,
            task.model_name,
            task.endpoint_url,
            task.scenario,
            task.simulation.backend,
            task.prompt.trace.path,
            task.prompt.trace.format,
        ]
            .some((value) => value.toLowerCase().includes(search));
    }).sort((left, right) => {
        const byCreated = Date.parse(right.created_at) - Date.parse(left.created_at);
        return Number.isNaN(byCreated) || byCreated === 0 ? right.id.localeCompare(left.id) : byCreated;
    });
    const summaries = filtered.slice(0, options.limit).map((task) => ({
        ...task,
        logs: [],
        result: task.result ? {
            ...task.result,
            artifacts: [],
            per_request: [],
            backend_metrics: {},
        } : null,
    }));
    return { tasks: summaries, total: filtered.length, counts };
}

export async function createTask(input: {
    name: string;
    description: string;
    scenario: SimulationTask['scenario'];
    backend: SimulationTask['simulation']['backend'];
    endpoint_url: string;
    model_name: string;
    trace_dataset: string;
    trace_path: string;
    tokenizer: string | null;
    duration_seconds: number;
    scale_factor: number;
    trace_timeout_seconds: number;
    fixed_schedule: boolean;
    stream: boolean;
    backend_options: Record<string, unknown>;
}): Promise<SimulationTask> {
    const configuredLimit = Number(process.env.SIMULATION_MAX_CONCURRENT_TASKS || 1);
    const maxConcurrentTasks = Number.isInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 1;
    const activeTasks = [...tasks.values()].filter((task) => ['queued', 'running'].includes(task.status)).length;
    if (activeTasks + pendingCreates >= maxConcurrentTasks) {
        throw new SimulationConfigurationError(
            `The maximum number of concurrent simulation tasks (${maxConcurrentTasks}) is running`,
        );
    }
    const descriptor = listBackends().find((candidate) => candidate.name === input.backend);
    if (!descriptor) {
        throw new SimulationConfigurationError(`Unknown simulation backend '${input.backend}'`);
    }
    const preset = TRACE_PRESETS[input.trace_dataset];
    if (!preset) {
        throw new SimulationConfigurationError(`Unknown trace dataset '${input.trace_dataset}'`);
    }
    if (!descriptor.scenarios.some((scenario) => scenario.name === input.scenario)) {
        throw new SimulationConfigurationError(`Backend '${input.backend}' does not support scenario '${input.scenario}'`);
    }
    const traceFormats = descriptor.capabilities.trace_formats;
    if (!Array.isArray(traceFormats) || !traceFormats.includes(preset.trace_format)) {
        throw new SimulationConfigurationError(`Backend '${input.backend}' does not support dataset '${input.trace_dataset}'`);
    }
    if (preset.scenario !== input.scenario) {
        throw new SimulationConfigurationError(`Dataset '${input.trace_dataset}' belongs to scenario '${preset.scenario}'`);
    }
    if (path.basename(input.trace_path) !== preset.filename) {
        throw new SimulationConfigurationError(`Dataset '${input.trace_dataset}' does not match the selected trace file`);
    }
    pendingCreates++;
    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 8);
    const task: SimulationTask = {
        id, name: input.name, description: input.description, scenario: input.scenario, status: 'queued',
        endpoint_url: input.endpoint_url.replace(/\/+$/, ''), model_name: input.model_name,
        simulation: {
            backend: input.backend, backend_options: input.backend_options,
            duration_seconds: input.duration_seconds, num_requests: null, stream: input.stream,
            warmup_enabled: false, grace_period_seconds: 30,
        },
        prompt: {
            type: 'trace', dataset: { name: input.trace_dataset, scenario: preset.scenario, tokenizer: input.tokenizer },
            trace: {
                path: input.trace_path, format: preset.trace_format, fixed_schedule: input.fixed_schedule,
                timeout_seconds: input.trace_timeout_seconds, synthesis_speedup_ratio: input.scale_factor,
            },
        },
        task_dir: path.join(taskRoot(), id), progress_percent: 0, progress_message: 'Queued',
        logs: [], result: null, error_message: null, created_at: new Date().toISOString(),
        started_at: null, completed_at: null, owner_pid: null, owner_instance_id: null,
    };
    try {
        const backend = getBackend(input.backend);
        await backend.validate(task);
        tasks.set(id, task);
        await saveTask(task);
    } catch (error) {
        tasks.delete(id);
        throw error;
    } finally {
        pendingCreates--;
    }
    const runner = new Promise<void>((resolve) => {
        setImmediate(() => {
            if (task.status === 'cancelled') return resolve();
            void runTask(task).then(resolve);
        });
    }).finally(() => runners.delete(id));
    runners.set(id, runner);
    return task;
}

async function runTask(task: SimulationTask): Promise<void> {
    const controller = new AbortController();
    controllers.set(task.id, controller);
    const persist = () => saveTask(task).catch((error) => console.error(`Unable to save simulation task ${task.id}:`, error));
    const context: RunContext = {
        signal: controller.signal,
        log(message) {
            if (!message) return;
            task.logs.push(`[${new Date().toISOString()}] ${message}`);
            const configuredLogLimit = Number(process.env.SIMULATION_MAX_TASK_LOG_LINES || 500);
            const maxLogLines = Number.isInteger(configuredLogLimit) && configuredLogLimit > 0
                ? configuredLogLimit
                : 500;
            if (task.logs.length > maxLogLines) task.logs.splice(0, task.logs.length - maxLogLines);
            void persist();
        },
        progress(percent, message) {
            task.progress_percent = percent;
            task.progress_message = message;
            void persist();
        },
    };
    task.status = 'running';
    task.owner_pid = process.pid;
    task.owner_instance_id = serviceInstanceId;
    task.started_at = new Date().toISOString();
    task.progress_message = 'Simulation running';
    await saveTask(task);
    try {
        task.result = await getBackend(task.simulation.backend).run(task, context);
        task.status = 'completed';
        task.progress_percent = 100;
        task.progress_message = 'Simulation completed';
    } catch (error) {
        if (error instanceof SimulationCancelledError) {
            task.status = 'cancelled';
            task.progress_message = 'Simulation cancelled';
        } else {
            task.status = 'failed';
            task.progress_message = 'Simulation failed';
            task.error_message = error instanceof SimulationError ? error.message : `Unexpected simulation error: ${(error as Error).message}`;
            if (!(error instanceof SimulationError)) console.error(`Unexpected simulation task failure ${task.id}:`, error);
        }
    } finally {
        task.completed_at = new Date().toISOString();
        controllers.delete(task.id);
        await saveTask(task);
    }
}

export async function stopTask(id: string): Promise<void> {
    const task = await loadTask(id);
    if (!task) throw new SimulationConfigurationError('Simulation task not found');
    if (!['queued', 'running'].includes(task.status)) throw new SimulationConfigurationError('Simulation task is not running');
    const controller = controllers.get(id);
    if (controller) {
        controller.abort();
    } else {
        task.status = 'cancelled';
        task.completed_at = new Date().toISOString();
    }
    task.progress_message = 'Cancellation requested';
    await saveTask(task);
}

export async function deleteTask(id: string): Promise<void> {
    const task = await loadTask(id);
    if (!task) throw new SimulationConfigurationError('Simulation task not found');
    if (runners.has(id) || ['queued', 'running'].includes(task.status)) {
        throw new SimulationConfigurationError('Stop the simulation task before deleting it');
    }
    await saveQueues.get(id);
    const directory = path.join(taskRoot(), id);
    if (path.resolve(task.task_dir) !== directory) {
        throw new SimulationConfigurationError('Simulation task directory is invalid');
    }
    await fsp.rm(directory, { recursive: true });
    tasks.delete(id);
    controllers.delete(id);
    saveQueues.delete(id);
}

export const serviceTestHelpers = { tasks, controllers, runners };
