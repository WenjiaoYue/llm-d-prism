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

import { ChildProcessByStdio, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { SimulationCancelledError, SimulationExecutionError } from './types.ts';

export interface CommandResult {
    returnCode: number;
    startedAt: Date;
    completedAt: Date;
    stdoutPath: string;
    stderrPath: string;
}

export interface RunContext {
    signal: AbortSignal;
    /* eslint-disable no-unused-vars */
    log(message: string): void;
    progress(percent: number, message: string): void;
    /* eslint-enable no-unused-vars */
    process?: SimulationChild;
}

type SimulationChild = ChildProcessByStdio<null, Readable, Readable>;

export function executableAvailability(executable: string) {
    const probe = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 10_000, shell: false });
    if (probe.error && (probe.error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { available: false, version: null, unavailable_reason: `Executable '${executable}' was not found in PATH` };
    }
    const output = (probe.stdout || probe.stderr || '').trim().split(/\r?\n/)[0]?.slice(0, 200) || null;
    return { available: true, version: probe.status === 0 ? output : null, unavailable_reason: null };
}

async function terminate(child: SimulationChild, graceMs = 5000): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const exited = new Promise<boolean>((resolve) => child.once('exit', () => resolve(true)));
    if (await Promise.race([exited, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs))])) return;
    child.kill('SIGKILL');
    await exited;
}

export async function executeCommand(
    executable: string,
    args: string[],
    artifactDir: string,
    timeoutSeconds: number,
    context: RunContext,
): Promise<CommandResult> {
    await fsp.mkdir(artifactDir, { recursive: true });
    const stdoutPath = path.join(artifactDir, 'stdout.log');
    const stderrPath = path.join(artifactDir, 'stderr.log');
    const stdout = fs.createWriteStream(stdoutPath);
    const stderr = fs.createWriteStream(stderrPath);
    const startedAt = new Date();
    let child: SimulationChild;
    try {
        child = spawn(executable, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        stdout.end();
        stderr.end();
        throw new SimulationExecutionError(String(error));
    }
    context.process = child;
    child.stdout.pipe(stdout);
    child.stderr.pipe(stderr);
    child.stdout.on('data', (data: Buffer) => context.log(data.toString('utf8').trimEnd()));
    child.stderr.on('data', (data: Buffer) => context.log(data.toString('utf8').trimEnd()));

    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    const cancelled = new Promise<'cancelled'>((resolve) => {
        abort = () => resolve('cancelled');
        context.signal.addEventListener('abort', abort, { once: true });
    });
    const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutSeconds * 1000);
    });
    try {
        const outcome = await Promise.race([exit, cancelled, timedOut]);
        if (outcome === 'cancelled') {
            await terminate(child);
            await Promise.all([finished(stdout), finished(stderr)]);
            throw new SimulationCancelledError('Simulation was cancelled');
        }
        if (outcome === 'timeout') {
            await terminate(child);
            await Promise.all([finished(stdout), finished(stderr)]);
            throw new SimulationExecutionError(`Simulation timed out after ${timeoutSeconds} seconds`);
        }
        await Promise.all([finished(stdout), finished(stderr)]);
        if (outcome.code !== 0) {
            const tail = (await fsp.readFile(stderrPath, 'utf8')).slice(-2000);
            throw new SimulationExecutionError(`Simulation exited with code ${outcome.code}: ${tail}`);
        }
        return { returnCode: outcome.code, startedAt, completedAt: new Date(), stdoutPath, stderrPath };
    } finally {
        if (timer) clearTimeout(timer);
        if (abort) context.signal.removeEventListener('abort', abort);
        context.process = undefined;
        stdout.end();
        stderr.end();
    }
}
