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
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import readline from 'node:readline';
import { EnvHttpProxyAgent, fetch as proxyAwareFetch } from 'undici';
import { SimulationConfigurationError, SimulationScenarioName, TraceFormat } from './types.ts';

const MOONCAKE_REVISION = '9fbd622256e7a26aeea9f038e316eeb58203c102';
const BAILIAN_REVISION = '5f7439c51ec248a0c585f7d90a41a6f57773b912';
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const downloadDispatcher = new EnvHttpProxyAgent();

export interface TracePreset {
    name: string;
    filename: string;
    trace_format: TraceFormat;
    scenario: SimulationScenarioName;
    url: string;
    sha256: string;
    license: string;
    source_repository: string;
    description: string;
}

const mooncakeUrl = (filePath: string) =>
    `https://raw.githubusercontent.com/kvcache-ai/Mooncake/${MOONCAKE_REVISION}/${filePath}`;
const bailianUrl = (filename: string) =>
    `https://media.githubusercontent.com/media/alibaba-edu/qwen-bailian-usagetraces-anon/${BAILIAN_REVISION}/${filename}`;

export const TRACE_PRESETS: Record<string, TracePreset> = Object.fromEntries([
    {
        name: 'mooncake-arxiv', filename: 'mooncake_trace.jsonl', trace_format: 'mooncake_trace', scenario: 'chat',
        url: mooncakeUrl('FAST25-release/arxiv-trace/mooncake_trace.jsonl'),
        sha256: 'b434f1816a707f4bac697235588184ebc374c9907cb981bb65fb0643471fe711',
        license: 'Apache-2.0', source_repository: 'https://github.com/kvcache-ai/Mooncake',
        description: 'Original Mooncake arXiv trace used by AIPerf documentation.',
    },
    {
        name: 'mooncake-conversation', filename: 'conversation_trace.jsonl', trace_format: 'mooncake_trace', scenario: 'chat',
        url: mooncakeUrl('FAST25-release/traces/conversation_trace.jsonl'),
        sha256: 'b8cbb061a85206d729d91cdc2981f43c9e0d99209dce588d3af5f7934408b9df',
        license: 'Apache-2.0', source_repository: 'https://github.com/kvcache-ai/Mooncake',
        description: "Mooncake FAST'25 conversation workload.",
    },
    {
        name: 'mooncake-toolagent', filename: 'toolagent_trace.jsonl', trace_format: 'mooncake_trace', scenario: 'api-calling',
        url: mooncakeUrl('FAST25-release/traces/toolagent_trace.jsonl'),
        sha256: '48a2db1a13d3bc05e6330140c64f604ba366df20d3c9e128b5c35a01c1fa5f71',
        license: 'Apache-2.0', source_repository: 'https://github.com/kvcache-ai/Mooncake',
        description: "Mooncake FAST'25 tool and agent workload.",
    },
    {
        name: 'mooncake-synthetic', filename: 'synthetic_trace.jsonl', trace_format: 'mooncake_trace', scenario: 'chat',
        url: mooncakeUrl('FAST25-release/traces/synthetic_trace.jsonl'),
        sha256: 'bd070915a98fc0ed264d7cfef2ce746002eb3076a695ec31ba2674c0111ec131',
        license: 'Apache-2.0', source_repository: 'https://github.com/kvcache-ai/Mooncake',
        description: "Mooncake FAST'25 synthetic Poisson workload.",
    },
    {
        name: 'bailian-trace-a', filename: 'qwen_traceA_blksz_16.jsonl', trace_format: 'bailian_trace', scenario: 'chat',
        url: bailianUrl('qwen_traceA_blksz_16.jsonl'),
        sha256: '07cedc9ed8aff301994ac68ed4aede8123b7603673575eeba9dd677de663db17',
        license: 'Apache-2.0', source_repository: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
        description: 'Alibaba Bailian anonymized to-C trace (about 56 MB).',
    },
    {
        name: 'bailian-trace-b', filename: 'qwen_traceB_blksz_16.jsonl', trace_format: 'bailian_trace', scenario: 'api-calling',
        url: bailianUrl('qwen_traceB_blksz_16.jsonl'),
        sha256: '68e3f98e2d601d60d0abf4b89bc8a3654372abab7b1cde6373a13d0054379d59',
        license: 'Apache-2.0', source_repository: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
        description: 'Alibaba Bailian anonymized B2B trace (about 96 MB).',
    },
    {
        name: 'bailian-coder', filename: 'qwen_coder_blksz_16.jsonl', trace_format: 'bailian_trace', scenario: 'coding',
        url: bailianUrl('qwen_coder_blksz_16.jsonl'),
        sha256: '3d74974cebb7bccb69b1ca6ea210a44d9a3033443c0271ed015327284dea1aff',
        license: 'Apache-2.0', source_repository: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
        description: 'Alibaba Bailian anonymized code-generation trace (about 132 MB).',
    },
    {
        name: 'bailian-thinking', filename: 'qwen_thinking_blksz_16.jsonl', trace_format: 'bailian_trace', scenario: 'chat',
        url: bailianUrl('qwen_thinking_blksz_16.jsonl'),
        sha256: '41ac36d9d1b54d084eeb6b05e9d142ba9d02f8bf79cfc9fff418d8ab7cdee906',
        license: 'Apache-2.0', source_repository: 'https://github.com/alibaba-edu/qwen-bailian-usagetraces-anon',
        description: 'Alibaba Bailian anonymized thinking trace (about 28 MB).',
    },
].map((preset) => [preset.name, preset as TracePreset]));

export function traceRoot(): string {
    return path.resolve(process.env.TRACE_REPLAY_DATA_DIR || 'data/traces');
}

export async function resolveTracePath(input: string): Promise<string> {
    if (!input) throw new SimulationConfigurationError('Trace replay requires trace_path');
    const root = traceRoot();
    const candidate = path.resolve(root, input);
    let resolvedRoot: string;
    let resolved: string;
    try {
        resolvedRoot = await fsp.realpath(root);
        resolved = await fsp.realpath(candidate);
    } catch {
        throw new SimulationConfigurationError(`Trace path does not exist: ${candidate}`);
    }
    const relative = path.relative(resolvedRoot, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new SimulationConfigurationError(`Trace path must be inside ${resolvedRoot}`);
    }
    if (!(await fsp.stat(resolved)).isFile()) {
        throw new SimulationConfigurationError(`Trace path must be a file: ${resolved}`);
    }
    return resolved;
}

export async function listTracePresets() {
    const root = traceRoot();
    return Promise.all(Object.keys(TRACE_PRESETS).sort().map(async (name) => {
        const preset = TRACE_PRESETS[name];
        const destination = path.join(root, preset.filename);
        let size: number | null = null;
        try { size = (await fsp.stat(destination)).size; } catch { size = null; }
        return { ...preset, downloaded: size !== null, path: destination, size_bytes: size };
    }));
}

async function validateTrace(filePath: string, format: TraceFormat): Promise<void> {
    const handle = await fsp.open(filePath, 'r');
    try {
        if (format === 'baseten_trace') {
            const stat = await handle.stat();
            if (stat.size < 8) throw new Error('baseten_trace must be a Parquet file');
            const head = Buffer.alloc(4);
            const tail = Buffer.alloc(4);
            await handle.read(head, 0, 4, 0);
            await handle.read(tail, 0, 4, stat.size - 4);
            if (!head.equals(Buffer.from('PAR1')) || !tail.equals(Buffer.from('PAR1'))) {
                throw new Error('baseten_trace must be a Parquet file');
            }
            return;
        }
        await handle.close();
        const lines = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
        let firstLine: string | undefined;
        for await (const line of lines) {
            if (line.trim()) {
                firstLine = line;
                break;
            }
        }
        lines.close();
        if (!firstLine) throw new Error('trace file is empty');
        if (firstLine.startsWith('version https://git-lfs.github.com/spec')) {
            throw new Error('download returned a Git LFS pointer instead of trace data');
        }
        const record = JSON.parse(firstLine) as Record<string, unknown>;
        const required = ['timestamp', 'input_length', 'output_length'];
        if (format === 'bailian_trace') required.push('chat_id', 'parent_chat_id', 'turn');
        const missing = required.filter((key) => !(key in record));
        if (missing.length) throw new Error(`${format} first record is missing: ${missing.join(', ')}`);
    } finally {
        await handle.close().catch(() => {});
    }
}

export async function downloadTracePreset(name: string, force = false, maxBytes = DEFAULT_MAX_BYTES) {
    const preset = TRACE_PRESETS[name];
    if (!preset) throw new Error(`unknown trace preset: ${name}`);
    const destination = path.join(traceRoot(), preset.filename);
    const lock = path.join(path.dirname(destination), `.${path.basename(destination)}.lock`);
    const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${crypto.randomUUID()}.tmp`);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    let lockHandle: fs.promises.FileHandle | undefined;
    try {
        lockHandle = await fsp.open(lock, 'wx', 0o600);
        if (!force && fs.existsSync(destination)) throw new Error(`${destination} already exists; pass force=true to replace it`);
        const fetchTrace = async (url: string) => {
            try {
                return await proxyAwareFetch(url, {
                    dispatcher: downloadDispatcher,
                    redirect: 'manual',
                    headers: { 'User-Agent': 'Prism-trace-downloader/1' },
                    signal: AbortSignal.timeout(60_000),
                });
            } catch (error) {
                const cause = (error as Error & { cause?: Error }).cause;
                throw new Error(`trace download request failed: ${cause?.message || (error as Error).message}`);
            }
        };
        const response = await fetchTrace(preset.url);
        let current = response;
        let redirects = 0;
        while ([301, 302, 303, 307, 308].includes(current.status)) {
            const location = current.headers.get('location');
            if (!location) throw new Error('download redirect did not include a location');
            const next = new URL(location, current.url);
            if (next.protocol !== 'https:') throw new Error('refusing redirect to a non-HTTPS URL');
            if (++redirects > 10) throw new Error('too many download redirects');
            await current.body?.cancel();
            current = await fetchTrace(next.toString());
        }
        if (!current.ok || !current.body) throw new Error(`trace download failed with HTTP ${current.status}`);
        if (new URL(current.url).protocol !== 'https:') throw new Error('final download URL is not HTTPS');
        const length = Number(current.headers.get('content-length'));
        if (Number.isFinite(length) && length > maxBytes) throw new Error(`download exceeds max_bytes limit (${maxBytes})`);
        const digest = crypto.createHash('sha256');
        let downloaded = 0;
        const limiter = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                downloaded += chunk.byteLength;
                if (downloaded > maxBytes) throw new Error(`download exceeds max_bytes limit (${maxBytes})`);
                digest.update(chunk);
                controller.enqueue(chunk);
            },
        });
        await pipeline(Readable.fromWeb(current.body.pipeThrough(limiter) as never), fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
        const sha256 = digest.digest('hex');
        if (sha256 !== preset.sha256) throw new Error(`SHA-256 mismatch: expected ${preset.sha256}, got ${sha256}`);
        await validateTrace(temporary, preset.trace_format);
        await fsp.rename(temporary, destination);
        const metadataPath = `${destination}.metadata.json`;
        const metadataTemporary = `${metadataPath}.${crypto.randomUUID()}.tmp`;
        try {
            await fsp.writeFile(metadataTemporary, `${JSON.stringify({
                preset: preset.name, trace_format: preset.trace_format, source_url: preset.url,
                sha256, downloaded_at: new Date().toISOString(), license: preset.license,
                source_repository: preset.source_repository, description: preset.description,
            }, null, 2)}\n`, { mode: 0o600 });
            await fsp.rename(metadataTemporary, metadataPath);
        } finally {
            await fsp.rm(metadataTemporary, { force: true });
        }
        return { path: destination, trace_format: preset.trace_format, sha256, metadata_path: metadataPath, size_bytes: downloaded };
    } finally {
        await lockHandle?.close();
        if (lockHandle) await fsp.rm(lock, { force: true });
        await fsp.rm(temporary, { force: true });
    }
}
