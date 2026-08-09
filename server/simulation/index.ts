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

import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { validateGitHubToken } from '../oauth.ts';
import { listBackends } from './backends.ts';
import { createTask, deleteTask, listTasks, loadTask, stopTask } from './service.ts';
import { downloadTracePreset, listTracePresets, traceRoot } from './traces.ts';
import { SimulationConfigurationError } from './types.ts';

export const simulationRouter = Router();
let activeDownloads = 0;
const authorizationCache = new Map<string, { permission: string; expiresAt: number }>();

async function requireSimulationOperator(req: Request, res: Response, next: NextFunction) {
    if (process.env.SIMULATION_ALLOW_UNAUTHENTICATED === 'true') return next();
    const token = req.header('X-Prism-Github-Token');
    if (!token) return res.status(401).json({ detail: 'Simulation operator authentication is required' });
    try {
        const cached = authorizationCache.get(token);
        let permission = cached?.expiresAt && cached.expiresAt > Date.now() ? cached.permission : null;
        if (!permission) {
            permission = (await validateGitHubToken(token)).permission;
            authorizationCache.set(token, { permission, expiresAt: Date.now() + 60_000 });
            if (authorizationCache.size > 256) {
                authorizationCache.delete(authorizationCache.keys().next().value as string);
            }
        }
        if (!['user', 'admin'].includes(permission)) {
            return res.status(403).json({ detail: 'Simulation operator permission is required' });
        }
        return next();
    } catch {
        return res.status(401).json({ detail: 'Invalid simulation operator credentials' });
    }
}

const createSchema = z.object({
    name: z.string().default('Trace simulation'),
    description: z.string().default(''),
    scenario: z.enum(['chat', 'api-calling', 'coding']),
    backend: z.enum(['aiperf', 'trace-replayer']).default('trace-replayer'),
    endpoint_url: z.string().url(),
    model_name: z.string().min(1),
    trace_dataset: z.string().min(1),
    trace_path: z.string().min(1),
    tokenizer: z.string().min(1).nullable().optional().default(null),
    duration_seconds: z.number().int().min(1).default(60),
    scale_factor: z.number().positive().default(1),
    trace_timeout_seconds: z.number().int().min(1).default(3600),
    fixed_schedule: z.boolean().default(true),
    stream: z.boolean().default(true),
    backend_options: z.record(z.string(), z.unknown()).default({}),
}).strict();

const downloadSchema = z.object({
    preset: z.string().min(1),
    force: z.boolean().default(false),
}).strict();

const listTasksSchema = z.object({
    status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']).optional(),
    scenario: z.enum(['chat', 'api-calling', 'coding']).optional(),
    search: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

function validationDetail(error: z.ZodError): string {
    return error.issues.map((issue) => `${issue.path.join('.') || 'request'}: ${issue.message}`).join('; ');
}

simulationRouter.get('/api/simulation/backends', (_req, res) => {
    res.json({ backends: listBackends() });
});

simulationRouter.get('/api/simulation/scenarios', (_req, res) => {
    const backends = listBackends();
    const scenarios = new Map();
    for (const backend of backends) {
        for (const scenario of backend.scenarios) {
            const current = scenarios.get(scenario.name);
            scenarios.set(scenario.name, {
                ...scenario,
                supported_backends: [...new Set([...(current?.supported_backends || []), backend.name])],
            });
        }
    }
    res.json({ scenarios: [...scenarios.values()] });
});

simulationRouter.get('/api/simulation/trace-datasets', async (_req, res) => {
    const backends = listBackends();
    const presets = (await listTracePresets()).map((preset) => ({
        ...preset,
        supported_backends: backends
            .filter((backend) => (
                backend.scenarios.some((scenario) => scenario.name === preset.scenario)
                && Array.isArray(backend.capabilities.trace_formats)
                && backend.capabilities.trace_formats.includes(preset.trace_format)
            ))
            .map((backend) => backend.name),
    }));
    res.json({ data_dir: traceRoot(), presets });
});

simulationRouter.post('/api/simulation/trace-datasets/download', requireSimulationOperator, async (req, res) => {
    const parsed = downloadSchema.safeParse(req.body);
    if (!parsed.success) return res.status(422).json({ detail: validationDetail(parsed.error) });
    const configuredLimit = Number(process.env.SIMULATION_MAX_CONCURRENT_DOWNLOADS || 1);
    const maxDownloads = Number.isInteger(configuredLimit) && configuredLimit > 0 ? configuredLimit : 1;
    if (activeDownloads >= maxDownloads) {
        return res.status(429).json({ detail: 'The maximum number of concurrent trace downloads is running' });
    }
    activeDownloads++;
    try {
        return res.json(await downloadTracePreset(parsed.data.preset, parsed.data.force));
    } catch (error) {
        return res.status(400).json({ detail: (error as Error).message });
    } finally {
        activeDownloads--;
    }
});

simulationRouter.post('/api/simulation/tasks', requireSimulationOperator, async (req, res) => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return res.status(422).json({ detail: validationDetail(parsed.error) });
    try {
        const task = await createTask(parsed.data);
        return res.status(202).json({ task_id: task.id, status: 'queued', task });
    } catch (error) {
        if (error instanceof SimulationConfigurationError) return res.status(400).json({ detail: error.message });
        console.error('Unable to create simulation task:', error);
        return res.status(500).json({ detail: 'Unable to create simulation task' });
    }
});

simulationRouter.get('/api/simulation/tasks', requireSimulationOperator, async (req, res) => {
    const parsed = listTasksSchema.safeParse(req.query);
    if (!parsed.success) return res.status(422).json({ detail: validationDetail(parsed.error) });
    try {
        return res.json(await listTasks(parsed.data));
    } catch (error) {
        console.error('Unable to list simulation tasks:', error);
        return res.status(500).json({ detail: 'Unable to list simulation tasks' });
    }
});

simulationRouter.get('/api/simulation/tasks/:id', requireSimulationOperator, async (req, res) => {
    const task = await loadTask(req.params.id);
    if (!task) return res.status(404).json({ detail: 'Simulation task not found' });
    return res.json(task);
});

simulationRouter.post('/api/simulation/tasks/:id/stop', requireSimulationOperator, async (req, res) => {
    try {
        await stopTask(req.params.id);
        return res.json({ task_id: req.params.id, status: 'cancelling' });
    } catch (error) {
        if (error instanceof SimulationConfigurationError) {
            const status = error.message === 'Simulation task not found' ? 404 : 400;
            return res.status(status).json({ detail: error.message });
        }
        console.error('Unable to stop simulation task:', error);
        return res.status(500).json({ detail: 'Unable to stop simulation task' });
    }
});

simulationRouter.delete('/api/simulation/tasks/:id', requireSimulationOperator, async (req, res) => {
    try {
        await deleteTask(req.params.id);
        return res.json({ task_id: req.params.id, status: 'deleted' });
    } catch (error) {
        if (error instanceof SimulationConfigurationError) {
            const status = error.message === 'Simulation task not found' ? 404 : 409;
            return res.status(status).json({ detail: error.message });
        }
        console.error('Unable to delete simulation task:', error);
        return res.status(500).json({ detail: 'Unable to delete simulation task' });
    }
});

export * from './backends.ts';
export * from './process.ts';
export * from './service.ts';
export * from './traces.ts';
export * from './types.ts';
