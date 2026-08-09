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

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
    backendTestHelpers, executeCommand, listBackends, listTasks, loadTask, resolveTracePath,
    saveTask, serviceTestHelpers, simulationRouter, SimulationCancelledError, SimulationConfigurationError,
    SimulationTask, taskRoot, TRACE_PRESETS,
} from './index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const scratch = path.join(here, '.test-data');
const traces = path.join(scratch, 'traces');
const taskDir = path.join(scratch, 'tasks');
process.env.TRACE_REPLAY_DATA_DIR = traces;
process.env.SIMULATION_TASK_ROOT = taskDir;
process.env.SIMULATION_ALLOW_UNAUTHENTICATED = 'true';

async function request(method: string, requestPath: string, body?: unknown) {
    const app = express();
    app.use(express.json());
    app.use(simulationRouter);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    assert(address && typeof address === 'object');
    try {
        const response = await fetch(`http://127.0.0.1:${address.port}${requestPath}`, {
            method, headers: body === undefined ? undefined : { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() as Record<string, unknown> };
    } finally {
        await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
}

function makeTask(backend: 'aiperf' | 'trace-replayer', tracePath: string, tokenizer: string | null = null): SimulationTask {
    return {
        id: '1234abcd', name: 'test', description: '', scenario: 'chat', status: 'queued',
        endpoint_url: 'http://127.0.0.1:8000', model_name: 'test-model',
        simulation: {
            backend, backend_options: {}, duration_seconds: 60, num_requests: null,
            stream: true, warmup_enabled: false, grace_period_seconds: 30,
        },
        prompt: {
            type: 'trace', dataset: { tokenizer },
            trace: {
                path: tracePath, format: 'mooncake_trace', fixed_schedule: true,
                timeout_seconds: 900, synthesis_speedup_ratio: 1,
            },
        },
        task_dir: path.join(taskDir, '1234abcd'), progress_percent: 0, progress_message: 'Queued',
        logs: [], result: null, error_message: null, created_at: new Date().toISOString(),
        started_at: null, completed_at: null, owner_pid: null, owner_instance_id: null,
    };
}

async function main() {
    await fsp.rm(scratch, { recursive: true, force: true });
    await fsp.mkdir(traces, { recursive: true });
    const trace = path.join(traces, 'trace.jsonl');
    await fsp.writeFile(trace, '{}\n');

    const backends = listBackends();
    assert.deepEqual(backends.map((item) => item.name), ['aiperf', 'trace-replayer']);
    assert(backends.every((item) => typeof item.available === 'boolean' && 'version' in item));
    assert(backends.every((item) => item.scenarios.map((scenario) => scenario.name).join(',') === 'chat,api-calling,coding'));
    assert.deepEqual(
        backends.find((item) => item.name === 'trace-replayer')?.capabilities.trace_formats,
        ['mooncake_trace', 'bailian_trace'],
    );
    assert.equal(TRACE_PRESETS['bailian-thinking'].sha256, '41ac36d9d1b54d084eeb6b05e9d142ba9d02f8bf79cfc9fff418d8ab7cdee906');
    assert.equal(TRACE_PRESETS['bailian-coder'].scenario, 'coding');

    const scenarios = await request('GET', '/api/simulation/scenarios');
    assert.equal(scenarios.status, 200);
    const scenarioItems = scenarios.body.scenarios as Record<string, unknown>[];
    assert.deepEqual(scenarioItems.map((item) => item.name), ['chat', 'api-calling', 'coding']);
    assert(scenarioItems.every((item) => !('trace_path' in item) && !('trace' in item)));
    assert(scenarioItems.every((item) => Array.isArray(item.supported_backends)));

    const datasets = await request('GET', '/api/simulation/trace-datasets');
    assert.equal(datasets.status, 200);
    const datasetItems = datasets.body.presets as Record<string, unknown>[];
    const coderDataset = datasetItems.find((item) => item.name === 'bailian-coder');
    assert.equal(coderDataset?.scenario, 'coding');
    assert.deepEqual(coderDataset?.supported_backends, ['aiperf', 'trace-replayer']);

    const missingScenario = await request('POST', '/api/simulation/tasks', {
        endpoint_url: 'http://127.0.0.1:8000', model_name: 'model', trace_path: 'trace.jsonl',
    });
    assert.equal(missingScenario.status, 422);
    assert.match(String(missingScenario.body.detail), /scenario/);

    const mismatchedScenario = await request('POST', '/api/simulation/tasks', {
        name: 'mismatch',
        description: '',
        scenario: 'chat',
        backend: 'trace-replayer',
        endpoint_url: 'http://127.0.0.1:8000',
        model_name: 'model',
        trace_dataset: 'bailian-coder',
        trace_path: 'qwen_coder_blksz_16.jsonl',
        duration_seconds: 60,
        scale_factor: 1,
        trace_timeout_seconds: 3600,
        fixed_schedule: true,
        stream: true,
        backend_options: {},
    });
    assert.equal(mismatchedScenario.status, 400);
    assert.match(String(mismatchedScenario.body.detail), /belongs to scenario 'coding'/);

    const arbitraryDownload = await request('POST', '/api/simulation/trace-datasets/download', {
        preset: 'not-official', url: 'https://example.com/trace.jsonl',
    });
    assert.equal(arbitraryDownload.status, 422);
    const unknownPreset = await request('POST', '/api/simulation/trace-datasets/download', { preset: 'not-official' });
    assert.equal(unknownPreset.status, 400);

    assert.equal(await resolveTracePath('trace.jsonl'), trace);
    await assert.rejects(resolveTracePath('../outside.jsonl'), SimulationConfigurationError);
    const outside = path.join(scratch, 'outside.jsonl');
    await fsp.writeFile(outside, '{}\n');
    await fsp.symlink(outside, path.join(traces, 'escape.jsonl'));
    await assert.rejects(resolveTracePath('escape.jsonl'), /inside/);

    const aiperf = new backendTestHelpers.AIPerfBackend();
    const aiperfTask = makeTask('aiperf', 'trace.jsonl');
    const aiperfCommand = await aiperf.command(aiperfTask);
    assert.deepEqual(aiperfCommand.args.slice(0, 2), ['profile', '--model']);
    assert.equal(aiperfCommand.args[aiperfCommand.args.indexOf('--custom-dataset-type') + 1], 'mooncake_trace');
    assert(aiperfCommand.args.includes('--fixed-schedule'));
    const aiperfArtifacts = path.join(aiperfTask.task_dir, 'artifacts', 'aiperf');
    await fsp.mkdir(aiperfArtifacts, { recursive: true });
    await fsp.writeFile(path.join(aiperfArtifacts, 'stdout.log'), '');
    await fsp.writeFile(path.join(aiperfArtifacts, 'stderr.log'), '');
    await fsp.writeFile(path.join(aiperfArtifacts, 'profile_export_aiperf.json'), JSON.stringify({
        request_latency: { avg: 50, p90: 75 }, time_to_first_token: { avg: 20, p90: 30 },
        inter_token_latency: { avg: 4 }, request_throughput: { avg: 2 },
        output_token_throughput: { avg: 100 }, benchmark_duration: { avg: 1 },
    }));
    await fsp.writeFile(path.join(aiperfArtifacts, 'profile_export.jsonl'), `${JSON.stringify({
        metrics: { input_sequence_length: { value: 128 }, output_sequence_length: { value: 64 } },
        error: null,
    })}\n`);
    const now = new Date();
    const aiperfResult = await aiperf.parse(aiperfTask, {
        returnCode: 0, startedAt: now, completedAt: now,
        stdoutPath: path.join(aiperfArtifacts, 'stdout.log'), stderrPath: path.join(aiperfArtifacts, 'stderr.log'),
    }, '0.12.0');
    assert.equal(aiperfResult.summary.total_input_tokens, 128);
    assert.equal((aiperfResult.summary.ttft as Record<string, unknown>).p90_ms, 30);

    const tokenizer = path.join(scratch, 'tokenizer');
    await fsp.mkdir(tokenizer);
    await fsp.writeFile(path.join(tokenizer, 'tokenizer.json'), '{}');
    await fsp.writeFile(path.join(tokenizer, 'tokenizer_config.json'), '{}');
    const replayer = new backendTestHelpers.TraceReplayerBackend();
    const replayTask = makeTask('trace-replayer', 'trace.jsonl', tokenizer);
    replayTask.simulation.backend_options = { num_producer: 2, channel_capacity: 128, threads: 8 };
    const replayCommand = await replayer.command(replayTask);
    assert.equal(replayCommand.args[replayCommand.args.indexOf('--dataset') + 1], 'mooncake');
    assert.equal(replayCommand.args[replayCommand.args.indexOf('--threads') + 1], '8');
    const replayArtifacts = path.join(replayTask.task_dir, 'artifacts', 'trace-replayer');
    await fsp.mkdir(replayArtifacts, { recursive: true });
    await fsp.writeFile(path.join(replayArtifacts, 'stdout.log'), '');
    await fsp.writeFile(path.join(replayArtifacts, 'stderr.log'), '');
    await fsp.writeFile(path.join(replayArtifacts, 'summary.json'), JSON.stringify({
        requests_total: '2', requests_success: '1', output_tokens_total: '64',
        duration_ms: '2000', throughput_rps: '1', throughput_tps: '32', e2e_mean_ms: '50',
    }));
    await fsp.writeFile(path.join(replayArtifacts, 'requests.jsonl'),
        `${JSON.stringify({ input_length: '128', s_time_drift: '1.5' })}\n${JSON.stringify({ input_length: '256', s_time_drift: '3.5' })}\n`);
    const replayResult = await replayer.parse(replayTask, {
        returnCode: 0, startedAt: now, completedAt: now,
        stdoutPath: path.join(replayArtifacts, 'stdout.log'), stderrPath: path.join(replayArtifacts, 'stderr.log'),
    }, 'test-version');
    assert.equal(replayResult.summary.total_input_tokens, 384);
    assert.equal(replayResult.summary.failed_requests, 1);
    assert.equal((replayResult.summary.drift as Record<string, unknown>).mean_ms, 2.5);
    assert.equal((replayResult.summary.drift as Record<string, unknown>).p95_ms, 3.5);

    process.env.TRACE_REPLAYER_TOKENIZER = tokenizer;
    const defaultTokenizerTask = makeTask('trace-replayer', 'trace.jsonl');
    await replayer.validate(defaultTokenizerTask);
    const defaultTokenizerCommand = await replayer.command(defaultTokenizerTask);
    assert.equal(defaultTokenizerCommand.args[defaultTokenizerCommand.args.indexOf('--tokenizer') + 1], path.join(tokenizer, 'tokenizer.json'));
    delete process.env.TRACE_REPLAYER_TOKENIZER;

    const commandArtifacts = path.join(scratch, 'command');
    const controller = new AbortController();
    const running = executeCommand(
        process.execPath, ['-e', 'setInterval(() => {}, 1000)'], commandArtifacts, 60,
        { signal: controller.signal, log() {}, progress() {} },
    );
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(running, SimulationCancelledError);
    await fsp.access(path.join(commandArtifacts, 'stdout.log'));
    await fsp.access(path.join(commandArtifacts, 'stderr.log'));

    const interrupted = makeTask('aiperf', 'trace.jsonl');
    interrupted.status = 'running';
    interrupted.owner_pid = 99999999;
    await saveTask(interrupted);
    const recovered = await loadTask(interrupted.id);
    assert.equal(recovered?.status, 'failed');
    assert.equal(recovered?.progress_message, 'Simulation interrupted by service restart');
    assert.equal(taskRoot(), taskDir);

    const active = makeTask('aiperf', 'trace.jsonl');
    active.status = 'queued';
    serviceTestHelpers.tasks.set(active.id, active);
    serviceTestHelpers.runners.set(active.id, Promise.resolve());
    assert.equal(await loadTask(active.id), active);
    serviceTestHelpers.tasks.delete(active.id);
    serviceTestHelpers.runners.delete(active.id);

    await fsp.rm(taskDir, { recursive: true, force: true });
    serviceTestHelpers.tasks.clear();
    const completed = makeTask('aiperf', 'trace.jsonl');
    completed.id = '11111111';
    completed.task_dir = path.join(taskDir, completed.id);
    completed.name = 'Older alpha run';
    completed.status = 'completed';
    completed.created_at = '2026-01-01T00:00:00.000Z';
    completed.completed_at = '2026-01-01T00:01:00.000Z';
    const failed = makeTask('aiperf', 'trace.jsonl');
    failed.id = '22222222';
    failed.task_dir = path.join(taskDir, failed.id);
    failed.name = 'Newest beta run';
    failed.scenario = 'coding';
    failed.status = 'failed';
    failed.created_at = '2026-01-03T00:00:00.000Z';
    failed.completed_at = '2026-01-03T00:01:00.000Z';
    const cancelled = makeTask('aiperf', 'trace.jsonl');
    cancelled.id = '33333333';
    cancelled.task_dir = path.join(taskDir, cancelled.id);
    cancelled.name = 'Middle alpha run';
    cancelled.status = 'cancelled';
    cancelled.created_at = '2026-01-02T00:00:00.000Z';
    cancelled.completed_at = '2026-01-02T00:01:00.000Z';
    const queued = makeTask('aiperf', 'trace.jsonl');
    queued.id = '44444444';
    queued.task_dir = path.join(taskDir, queued.id);
    queued.name = 'Interrupted alpha run';
    queued.created_at = '2025-12-31T00:00:00.000Z';
    await Promise.all([saveTask(completed), saveTask(failed), saveTask(cancelled), saveTask(queued)]);
    await fsp.mkdir(path.join(taskDir, 'deadbeef'), { recursive: true });
    await fsp.writeFile(path.join(taskDir, 'deadbeef', 'task.json'), '{"status":"completed"}');
    await fsp.writeFile(path.join(completed.task_dir, 'unrelated-secret.txt'), 'not returned');
    const completedFile = path.join(completed.task_dir, 'task.json');
    const completedJson = JSON.parse(await fsp.readFile(completedFile, 'utf8')) as Record<string, unknown>;
    completedJson.arbitrary_file = '/etc/passwd';
    await fsp.writeFile(completedFile, JSON.stringify(completedJson));

    const listed = await listTasks({ limit: 100 });
    assert.deepEqual(listed.tasks.map((task) => task.id), ['22222222', '33333333', '11111111', '44444444']);
    assert.deepEqual(listed.counts, { running: 0, completed: 1, failed: 2, cancelled: 1 });
    assert.equal(listed.total, 4);
    assert(!('arbitrary_file' in listed.tasks.find((task) => task.id === completed.id)!));
    assert.equal(listed.tasks.find((task) => task.id === queued.id)?.progress_message, 'Simulation interrupted by service restart');

    const filtered = await listTasks({ status: 'completed', search: 'alpha', limit: 1 });
    assert.equal(filtered.total, 1);
    assert.deepEqual(filtered.tasks.map((task) => task.id), ['11111111']);

    const scenarioFiltered = await listTasks({ scenario: 'coding', limit: 100 });
    assert.equal(scenarioFiltered.total, 1);
    assert.deepEqual(scenarioFiltered.tasks.map((task) => task.id), ['22222222']);

    const routeList = await request('GET', '/api/simulation/tasks?search=alpha&limit=2');
    assert.equal(routeList.status, 200);
    assert.equal(routeList.body.total, 3);
    assert.deepEqual((routeList.body.tasks as SimulationTask[]).map((task) => task.id), ['33333333', '11111111']);
    assert.deepEqual(routeList.body.counts, { running: 0, completed: 1, failed: 2, cancelled: 1 });
    const scenarioRoute = await request('GET', '/api/simulation/tasks?scenario=coding&limit=100');
    assert.equal(scenarioRoute.status, 200);
    assert.equal(scenarioRoute.body.total, 1);
    assert.deepEqual((scenarioRoute.body.tasks as SimulationTask[]).map((task) => task.id), ['22222222']);
    const invalidList = await request('GET', '/api/simulation/tasks?limit=101');
    assert.equal(invalidList.status, 422);

    const deleteResponse = await request('DELETE', '/api/simulation/tasks/11111111');
    assert.equal(deleteResponse.status, 200);
    assert.equal(deleteResponse.body.status, 'deleted');
    await assert.rejects(fsp.access(completed.task_dir), { code: 'ENOENT' });
    const deletedTask = await request('GET', '/api/simulation/tasks/11111111');
    assert.equal(deletedTask.status, 404);
}

try {
    await main();
    console.log('Simulation backend tests passed');
} finally {
    await fsp.rm(scratch, { recursive: true, force: true });
}
