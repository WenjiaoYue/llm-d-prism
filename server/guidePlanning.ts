// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import express from 'express';
import yaml from 'js-yaml';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readGuideSource } from './guideSourceFetch.ts';
import { inspectPlanningCluster } from './planningDiscovery.ts';
import { performance } from 'node:perf_hooks';
import { createGuideManifestCache } from './guideManifestCache.ts';
import { clusterSessionKubeconfig } from './clusterSession.ts';
import { executeRemoteInspection } from './remoteDeploy.ts';

/* YAML manifests and Kubernetes discovery responses are intentionally schema-dynamic. */
/* eslint-disable @typescript-eslint/no-explicit-any */

export const guidePlanningRouter = express.Router();

const GITHUB_REPOSITORY = process.env.LLM_D_GUIDES_REPOSITORY || 'llm-d/llm-d';
const GITHUB_REF = process.env.LLM_D_GUIDES_REF || 'main';
const GITHUB_API = 'https://api.github.com';
const CATALOG_TTL_MS = 5 * 60_000;
const FALLBACK_PATHS = [
    'guides/optimized-baseline/modelserver/gpu/vllm/base/kustomization.yaml',
    'guides/optimized-baseline/modelserver/gpu/vllm/base/patch-vllm.yaml',
    'guides/optimized-baseline/modelserver/gpu/sglang/base/kustomization.yaml',
    'guides/optimized-baseline/modelserver/gpu/sglang/base/patch-sglang.yaml',
    'guides/optimized-baseline/modelserver/gpu/trtllm/base/kustomization.yaml',
    'guides/optimized-baseline/modelserver/gpu/trtllm/base/patch-trtllm.yaml',
    'guides/optimized-baseline/modelserver/xpu/vllm/kustomization.yaml',
    'guides/optimized-baseline/modelserver/xpu/vllm/patch-vllm.yaml',
    'guides/optimized-baseline/modelserver/amd/sglang/kustomization.yaml',
    'guides/optimized-baseline/modelserver/amd/sglang/patch-sglang.yaml',
    'guides/optimized-baseline/modelserver/cpu/vllm/kustomization.yaml',
    'guides/optimized-baseline/modelserver/cpu/vllm/patch-vllm.yaml',
];

type JsonRecord = Record<string, any>;
type CatalogEntry = { id: string; label: string; accelerators: Array<{ id: string; modelServers: Array<{ id: string; variants: string[] }> }> };
type ManifestSet = { modelServer?: string; variant: string; files: Array<{ path: string; content: string }>; rendered: string; source: JsonRecord };

const execFileAsync = promisify(execFile);
const GUIDE_CACHE_ROOT = path.resolve(process.env.PRISM_GUIDE_CACHE_DIR || path.join(os.tmpdir(), `prism-guide-planning-${process.getuid?.() ?? 'default'}`));
const loadCachedManifest = createGuideManifestCache<ManifestSet>(24, {
    directory: path.join(GUIDE_CACHE_ROOT, 'manifests'),
    validate: (value: unknown): value is ManifestSet => {
        const item = value as ManifestSet | null;
        return Boolean(item && typeof item.rendered === 'string' && item.rendered.trim() && Array.isArray(item.files) && /^[0-9a-f]{40}$/.test(String(item.source?.commit || '')));
    },
});
const catalogFile = path.join(GUIDE_CACHE_ROOT, `catalog-${crypto.createHash('sha256').update(JSON.stringify([GITHUB_REPOSITORY, GITHUB_REF])).digest('hex')}.json`);
let catalogPending: Promise<NonNullable<typeof catalogCache>> | null = null;
let catalogCache: { expiresAt: number; paths: string[]; catalog: CatalogEntry[]; commit: string; localRoot?: string } | null = null;
// Bootstrap only remote catalogs. A configured working tree must always be read.
if (!process.env.LLM_D_ROOT) {
    try {
        const cached = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
        if (!cached.localRoot && Array.isArray(cached.paths) && Array.isArray(cached.catalog)
            && /^[0-9a-f]{40}$/.test(cached.commit) && cached.expiresAt > Date.now() - 24 * 60 * 60_000) catalogCache = cached;
    } catch { /* First boot, expired or corrupt metadata: load the catalog normally. */ }
}

function githubHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'llm-d-prism' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    return headers;
}

async function fetchText(url: string, accept = 'application/vnd.github+json'): Promise<string> {
    return readGuideSource(url, { ...githubHeaders(), Accept: accept });
}

function githubContentUrl(repository: string, manifestPath: string, ref: string): string {
    return `${GITHUB_API}/repos/${repository}/contents/${manifestPath.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`;
}

async function loadGuidePaths(): Promise<{ paths: string[]; commit: string; localRoot?: string }> {
    const configuredRoot = process.env.LLM_D_ROOT ? path.resolve(process.env.LLM_D_ROOT) : '';
    if (configuredRoot && fs.existsSync(path.join(configuredRoot, 'guides'))) {
        const commit = commandOutput('git', ['-C', configuredRoot, 'rev-parse', 'HEAD']);
        const paths = commandOutput('git', ['-C', configuredRoot, 'ls-files', 'guides'])
            .split('\n')
            .filter((item) => /^guides\/[^/]+\/modelserver\/.+\.ya?ml$/i.test(item));
        if (/^[0-9a-f]{40}$/.test(commit) && paths.length) {
            return { paths, commit, localRoot: configuredRoot };
        }
    }
    try {
        const url = `${GITHUB_API}/repos/${GITHUB_REPOSITORY}/git/trees/${encodeURIComponent(GITHUB_REF)}?recursive=1`;
        const payload = JSON.parse(await fetchText(url)) as JsonRecord;
        const paths = Array.isArray(payload.tree) ? payload.tree
            .filter((item: JsonRecord) => item.type === 'blob' && /^guides\/[^/]+\/modelserver\/.+\.ya?ml$/i.test(String(item.path)))
            .map((item: JsonRecord) => String(item.path)) : [];
        const commit = String(payload.sha || '');
        if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('GitHub tree did not resolve the requested ref to a commit');
        return { paths: paths.length ? paths : FALLBACK_PATHS, commit };
    } catch (error) {
        console.warn('[Guide Planning] Using fallback catalog:', error instanceof Error ? error.message : error);
        const llmDRoot = process.env.LLM_D_ROOT;
        if (!llmDRoot) throw error;
        const commit = commandOutput('git', ['-C', llmDRoot, 'rev-parse', 'HEAD']);
        if (!/^[0-9a-f]{40}$/.test(commit)) throw error;
        const paths = commandOutput('git', ['-C', llmDRoot, 'ls-files', 'guides'])
            .split('\n')
            .filter((item) => /^guides\/[^/]+\/modelserver\/.+\.ya?ml$/i.test(item));
        return { paths: paths.length ? paths : FALLBACK_PATHS, commit, localRoot: path.resolve(llmDRoot) };
    }
}

function catalogFromPaths(paths: string[]): CatalogEntry[] {
    const guides = new Map<string, Map<string, Map<string, Set<string>>>>();
    for (const manifestPath of paths) {
        const parts = manifestPath.split('/');
        if (parts.length < 5 || parts[0] !== 'guides' || parts[2] !== 'modelserver') continue;
        const [, guide, , accelerator, modelServer, ...rest] = parts;
        const variant = rest.length > 1 ? rest[0] : '.';
        if (!guides.has(guide)) guides.set(guide, new Map());
        const accelerators = guides.get(guide)!;
        if (!accelerators.has(accelerator)) accelerators.set(accelerator, new Map());
        const modelServers = accelerators.get(accelerator)!;
        if (!modelServers.has(modelServer)) modelServers.set(modelServer, new Set());
        modelServers.get(modelServer)!.add(variant);
    }
    return [...guides.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([id, accelerators]) => ({
        id,
        label: id.split('-').map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' '),
        accelerators: [...accelerators.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([accelerator, modelServers]) => ({
            id: accelerator,
            modelServers: [...modelServers.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([modelServer, variants]) => ({
                id: modelServer,
                variants: [...variants].sort((left, right) => (left === 'base' ? -1 : right === 'base' ? 1 : left.localeCompare(right))),
            })),
        })),
    }));
}

async function getCatalog() {
    if (catalogCache && catalogCache.expiresAt > Date.now()) return catalogCache;
    if (!catalogPending) {
        catalogPending = loadGuidePaths().then(({ paths, commit, localRoot }) => {
            catalogCache = { expiresAt: Date.now() + CATALOG_TTL_MS, paths, catalog: catalogFromPaths(paths), commit, localRoot };
            if (!localRoot) {
                try {
                    fs.mkdirSync(GUIDE_CACHE_ROOT, { recursive: true, mode: 0o700 });
                    const temporary = `${catalogFile}.${process.pid}.tmp`;
                    fs.writeFileSync(temporary, JSON.stringify(catalogCache), { mode: 0o600 });
                    fs.renameSync(temporary, catalogFile);
                } catch { /* Disk caching is optional. */ }
            }
            return catalogCache;
        }).finally(() => { catalogPending = null; });
    }
    if (catalogCache) {
        // Serve the last successful catalog while refreshing its pinned commit.
        // A failure keeps the existing usable source instead of blocking editing.
        void catalogPending.catch(() => {});
        return catalogCache;
    }
    return catalogPending;
}

function commandOutput(command: string, args: string[], timeout = 4000): string {
    try {
        return execFileSync(command, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return '';
    }
}

function parseAccelerators(): JsonRecord {
    const nvidia = commandOutput('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
    if (nvidia) {
        const devices = nvidia.split('\n').filter(Boolean).map((line) => {
            const [model, memoryMiB] = line.split(',').map((value) => value.trim());
            return { model, memoryGiB: Math.round(Number(memoryMiB) / 1024) };
        });
        return { vendor: 'nvidia', model: devices[0]?.model, count: devices.length, memoryGiB: devices[0]?.memoryGiB, devices };
    }
    const rocm = commandOutput('rocm-smi', ['--showproductname', '--showmeminfo', 'vram', '--csv']);
    if (rocm) return { vendor: 'amd', model: 'AMD accelerator', count: Math.max(1, (rocm.match(/^card\d+/gm) || []).length), raw: rocm.slice(0, 2000) };
    const xpu = commandOutput('xpu-smi', ['discovery', '-d']);
    if (xpu) return { vendor: 'intel', model: xpu.match(/Device Name\s*:\s*(.+)/i)?.[1]?.trim() || 'Intel XPU', count: Math.max(1, (xpu.match(/Device ID\s*:/gi) || []).length), raw: xpu.slice(0, 2000) };
    return { vendor: 'none', model: null, count: 0, memoryGiB: null, devices: [] };
}

function machineProfile(inspectAccelerators = true): JsonRecord {
    return {
        hostname: os.hostname(),
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        cpu: { model: os.cpus()[0]?.model || 'unknown', logicalCores: os.cpus().length },
        memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        accelerator: inspectAccelerators ? parseAccelerators() : { vendor: 'none', count: 0, devices: [] },
    };
}

function quantityNumber(value: unknown): number {
    const text = String(value || '0');
    const number = Number.parseFloat(text);
    if (!Number.isFinite(number)) return 0;
    if (text.endsWith('Ki')) return number / 1024 ** 2;
    if (text.endsWith('Mi')) return number / 1024;
    if (text.endsWith('Gi')) return number;
    if (text.endsWith('Ti')) return number * 1024;
    if (text.endsWith('m')) return number / 1000;
    return number;
}

function clusterProfile(version: JsonRecord, nodes: JsonRecord, deviceClasses: JsonRecord | null, resourceSlices: JsonRecord | null): JsonRecord {
    const nodeProfiles = (nodes.items || []).map((node: JsonRecord) => ({
            name: node.metadata?.name,
            labels: node.metadata?.labels || {},
            taints: node.spec?.taints || [],
            allocatable: node.status?.allocatable || {},
    }));
    const totals: JsonRecord = { cpu: 0, memoryGiB: 0, accelerators: {} };
    for (const node of nodeProfiles) {
        totals.cpu += quantityNumber(node.allocatable.cpu);
        totals.memoryGiB += quantityNumber(node.allocatable.memory);
        for (const [resource, value] of Object.entries(node.allocatable)) {
            if (/gpu|gaudi|xpu|tpu/i.test(resource) && !/monitor/i.test(resource)) {
                totals.accelerators[resource] = (totals.accelerators[resource] || 0) + quantityNumber(value);
            }
        }
    }
    const slices = (resourceSlices?.items || []).map((item: JsonRecord) => ({
        name: item.metadata?.name,
        nodeName: item.spec?.nodeName,
        driver: item.spec?.driver,
        devices: item.spec?.devices || [],
    }));
    const draDevices = slices.flatMap((slice: JsonRecord) =>
        (slice.devices || [])
        .filter((device: JsonRecord) => (
            /gpu|xpu/i.test(String(slice.driver || ''))
            || String(device.attributes?.type?.string || '').toLowerCase() === 'gpu'
        ))
        .map((device: JsonRecord) => ({
            name: device.name,
            driver: slice.driver,
            model: device.attributes?.model?.string || device.attributes?.family?.string || null,
            family: device.attributes?.family?.string || null,
            pciAddress: device.attributes?.pciAddress?.string || device.attributes?.['resource.kubernetes.io/pciBusID']?.string || null,
            memoryGiB: quantityNumber(device.capacity?.memory?.value ?? device.capacity?.memory),
            health: device.attributes?.health?.string || null,
        })),
    );
    const firstDevice = draDevices[0];
    const firstDriver = String(firstDevice?.driver || '');
    const accelerator = draDevices.length ? {
        vendor: /intel/i.test(firstDriver) ? 'intel' : /nvidia/i.test(firstDriver) ? 'nvidia' : /amd/i.test(firstDriver) ? 'amd' : firstDriver || 'unknown',
        model: firstDevice.model,
        count: draDevices.length,
        memoryGiB: firstDevice.memoryGiB || null,
        devices: draDevices,
        source: 'kubernetes-dra',
    } : null;
    return {
        version: version.serverVersion?.gitVersion,
        nodes: nodeProfiles,
        allocatable: totals,
        accelerator,
        deviceClasses: (deviceClasses?.items || []).map((item: JsonRecord) => item.metadata?.name),
        resourceSlices: slices.map((slice: JsonRecord) => ({ name: slice.name, nodeName: slice.nodeName, driver: slice.driver, deviceCount: slice.devices.length })),
        preflightPassed: true,
    };
}

async function discoverLocalCluster(kubeconfig: string | null = null): Promise<JsonRecord | null> {
    const inspected = await inspectPlanningCluster(kubeconfig);
    return inspected ? clusterProfile(inspected.version, inspected.nodes, inspected.deviceClasses, inspected.resourceSlices) : null;
}

function inspectionSections(output: string): Record<string, string> {
    const sections: Record<string, string> = {};
    const marker = /^__PRISM_([A-Z_]+)__$/gm;
    const matches = [...output.matchAll(marker)];
    matches.forEach((match, index) => {
        const start = (match.index || 0) + match[0].length;
        const end = matches[index + 1]?.index ?? output.length;
        sections[match[1]] = output.slice(start, end).trim();
    });
    return sections;
}

function parseJsonSection(sections: Record<string, string>, name: string): JsonRecord | null {
    try { return sections[name] ? JSON.parse(sections[name]) as JsonRecord : null; } catch { return null; }
}

function remoteAccelerators(sections: Record<string, string>): JsonRecord {
    if (sections.NVIDIA) {
        const devices = sections.NVIDIA.split('\n').filter(Boolean).map((line) => {
            const [model, memoryMiB] = line.split(',').map((value) => value.trim());
            return { model, memoryGiB: Math.round(Number(memoryMiB) / 1024) };
        });
        return { vendor: 'nvidia', model: devices[0]?.model, count: devices.length, memoryGiB: devices[0]?.memoryGiB, devices };
    }
    if (sections.ROCM) return { vendor: 'amd', model: 'AMD accelerator', count: Math.max(1, (sections.ROCM.match(/^card\d+/gm) || []).length), raw: sections.ROCM.slice(0, 2000) };
    if (sections.XPU) return { vendor: 'intel', model: sections.XPU.match(/Device Name\s*:\s*(.+)/i)?.[1]?.trim() || 'Intel XPU', count: Math.max(1, (sections.XPU.match(/Device ID\s*:/gi) || []).length), raw: sections.XPU.slice(0, 2000) };
    return { vendor: 'none', model: null, count: 0, memoryGiB: null, devices: [] };
}

async function discoverRemoteEnvironment(target: unknown, requestCredentials: unknown): Promise<{ machine: JsonRecord; cluster: JsonRecord | null }> {
    const command = [
        'printf "__PRISM_HOST__\\n"; hostname',
        'printf "__PRISM_PLATFORM__\\n"; uname -srm',
        'printf "__PRISM_CPU__\\n"; (lscpu -J 2>/dev/null || true)',
        'printf "__PRISM_CORES__\\n"; (getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)',
        'printf "__PRISM_MEMORY__\\n"; awk \'/MemTotal/ {print $2}\' /proc/meminfo 2>/dev/null',
        'printf "__PRISM_NVIDIA__\\n"; (nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null || true)',
        'printf "__PRISM_ROCM__\\n"; (rocm-smi --showproductname --showmeminfo vram --csv 2>/dev/null || true)',
        'printf "__PRISM_XPU__\\n"; (xpu-smi discovery -d 2>/dev/null || true)',
        'printf "__PRISM_K8S_VERSION__\\n"; (kubectl version -o json 2>/dev/null || true)',
        'printf "__PRISM_K8S_NODES__\\n"; (kubectl get nodes -o json 2>/dev/null || true)',
        'printf "__PRISM_DEVICE_CLASSES__\\n"; (kubectl get deviceclasses.resource.k8s.io -o json 2>/dev/null || true)',
        'printf "__PRISM_RESOURCE_SLICES__\\n"; (kubectl get resourceslices.resource.k8s.io -o json 2>/dev/null || true)',
    ].join('; ');
    const result = await executeRemoteInspection(target, requestCredentials, command);
    const sections = inspectionSections(result.stdout);
    const cpuJson = parseJsonSection(sections, 'CPU');
    const cpuModel = cpuJson?.lscpu?.find((item: JsonRecord) => item.field === 'Model name:')?.data || 'unknown';
    const version = parseJsonSection(sections, 'K8S_VERSION');
    const nodes = parseJsonSection(sections, 'K8S_NODES');
    const machine = {
        hostname: sections.HOST || 'remote-machine',
        platform: sections.PLATFORM || 'unknown',
        cpu: { model: cpuModel, logicalCores: Number(sections.CORES || 0) },
        memoryGiB: Number((Number(sections.MEMORY || 0) / 1024 ** 2).toFixed(1)),
        accelerator: remoteAccelerators(sections),
        connection: 'ssh',
    };
    const cluster = version && nodes ? clusterProfile(version, nodes, parseJsonSection(sections, 'DEVICE_CLASSES'), parseJsonSection(sections, 'RESOURCE_SLICES')) : null;
    return { machine, cluster };
}

function estimateModel(model: string): JsonRecord {
    const match = model.match(/(?:^|[-_])(\d+(?:\.\d+)?)b(?:[-_]|$)/i);
    const parametersBillions = match ? Number(match[1]) : null;
    return {
        id: model,
        parametersBillions,
        estimatedWeightMemoryGiB: parametersBillions ? Number((parametersBillions * 2 * 1.2 * 1e9 / 1024 ** 3).toFixed(1)) : null,
        assumption: parametersBillions ? 'BF16/FP16 weights plus 20% runtime overhead' : 'Model size could not be inferred from its ID',
    };
}

function knownAcceleratorMemoryGiB(model: unknown): number {
    const name = String(model || '').toLowerCase();
    if (/\bb60\b/.test(name)) return 24;
    if (/max\s*1550|max_1550/.test(name)) return 48;
    if (/max\s*1100|max_1100/.test(name)) return 48;
    return 0;
}

function acceleratorResource(resources: JsonRecord): [string, number] | null {
    for (const [name, value] of Object.entries(resources || {})) {
        if (/gpu|gaudi|xpu|tpu/i.test(name)) return [name, Number(value) || 0];
    }
    return null;
}

function setArgument(args: any[], name: string, value: number): void {
    const flag = `--${name}`;
    const index = args.findIndex((item) => typeof item === 'string' && (item === flag || item.startsWith(`${flag}=`)));
    if (index < 0) {
        args.push(`${flag}=${value}`);
    } else if (args[index] === flag && index + 1 < args.length) {
        args[index + 1] = String(value);
    } else {
        args[index] = `${flag}=${value}`;
    }
}

function setShellArgument(command: string, name: string, value: number): string {
    const pattern = new RegExp(`(--${name}(?:=|\\s+))[^\\s\\\\]+`, 'i');
    if (pattern.test(command)) return command.replace(pattern, `$1${value}`);
    return `${command.trimEnd()} \\\n                --${name}=${value}`;
}

const PD_ROUTING_PROXY_IMAGE = 'ghcr.io/llm-d/llm-d-router-disagg-sidecar:v0.9.0';

// --- User-supplied custom patches -------------------------------------------------
//
// Some topologies (e.g. a hand-built RDMA dual-rail overlay) are not expressed by any
// override this planner already understands, and are not published as a checked-in Guide
// overlay either. Rather than growing planDocuments' override surface indefinitely, a user
// can attach one or more small Kubernetes-style YAML patch documents to a single plan
// request. Patches are applied only to the in-memory `documents` array produced for that
// one request/response, are never written to disk or cached, and are never merged into the
// Guide catalog. Other guides, other plan requests, and Evaluation runs that do not
// themselves attach customPatches are therefore completely unaffected by this feature.
const MAX_CUSTOM_PATCH_FILES = 20;
const MAX_CUSTOM_PATCH_BYTES = 262_144; // 256 KiB per file, generous for a hand-written overlay

type CustomPatchInput = { path?: unknown; content?: unknown };
export type AppliedCustomPatch = { path: string; kind: string; name: string | null; action: 'merged' | 'appended' };

function isPlainObject(value: unknown): value is JsonRecord {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeArrayByName(target: any[], patch: any[]): any[] {
    const targetHasNames = target.every((item) => isPlainObject(item) && typeof item.name === 'string');
    const patchHasNames = patch.every((item) => isPlainObject(item) && typeof item.name === 'string');
    // Without a shared "name" merge key on both sides (the convention Kubernetes strategic
    // merge patch itself uses for containers/env/volumes/ports/device requests/...) there is
    // no safe way to align entries positionally, so the patch's array simply replaces the
    // guide's array — the same fallback JSON merge patch (RFC 7386) uses for arrays.
    if (!targetHasNames || !patchHasNames) return patch;
    const merged = target.map((item) => ({ ...item }));
    for (const patchItem of patch) {
        const index = merged.findIndex((item) => item.name === patchItem.name);
        if (index >= 0) merged[index] = deepMergePatch(merged[index], patchItem);
        else merged.push(patchItem);
    }
    return merged;
}

function deepMergePatch(target: any, patch: any): any {
    if (Array.isArray(patch)) return Array.isArray(target) ? mergeArrayByName(target, patch) : patch;
    if (isPlainObject(patch)) {
        const base: JsonRecord = isPlainObject(target) ? { ...target } : {};
        for (const [key, value] of Object.entries(patch)) {
            base[key] = key in base ? deepMergePatch(base[key], value) : value;
        }
        return base;
    }
    return patch;
}

function findPatchTargetIndex(documents: any[], patchDocument: JsonRecord, fileLabel: string): number {
    const kind = String(patchDocument.kind || '');
    const name = patchDocument.metadata?.name ? String(patchDocument.metadata.name) : null;
    const candidates = documents
        .map((document, index) => ({ document, index }))
        .filter(({ document }) => isPlainObject(document) && document.kind === kind && (!name || document.metadata?.name === name));
    if (name) return candidates[0]?.index ?? -1;
    if (candidates.length > 1) {
        throw Object.assign(new Error(`Custom patch ${fileLabel} targets kind "${kind}" without metadata.name, and the base manifest has ${candidates.length} matching resources. Add metadata.name to disambiguate.`), { status: 400 });
    }
    return candidates[0]?.index ?? -1;
}

/**
 * Merge user-uploaded patch YAML onto the planned documents for a single plan request.
 * Mutates `documents` in place and returns what was applied so it can be surfaced back to
 * the caller (and, downstream, recorded in the resulting configuration artifact's
 * provenance) for audit/reproducibility. Never touches the shared guide catalog cache or
 * any file on disk, so it cannot leak into other guides or other Evaluation runs.
 */
export function applyCustomPatches(documents: any[], customPatches: CustomPatchInput[], errors: string[], warnings: string[]): AppliedCustomPatch[] {
    const applied: AppliedCustomPatch[] = [];
    const files = Array.isArray(customPatches) ? customPatches : [];
    if (files.length > MAX_CUSTOM_PATCH_FILES) {
        errors.push(`Too many custom patch files (${files.length}); at most ${MAX_CUSTOM_PATCH_FILES} are allowed per plan request.`);
        return applied;
    }
    for (const patchFile of files) {
        const fileLabel = String(patchFile?.path || 'uploaded-patch.yaml').trim() || 'uploaded-patch.yaml';
        const content = String(patchFile?.content || '');
        if (!content.trim()) continue;
        if (Buffer.byteLength(content, 'utf8') > MAX_CUSTOM_PATCH_BYTES) {
            errors.push(`Custom patch ${fileLabel} is larger than the ${MAX_CUSTOM_PATCH_BYTES / 1024} KiB per-file limit.`);
            continue;
        }
        let patchDocuments: any[];
        try {
            patchDocuments = [];
            yaml.loadAll(content, (document) => { if (document) patchDocuments.push(document); });
        } catch (error) {
            errors.push(`Custom patch ${fileLabel} could not be parsed as YAML: ${error instanceof Error ? error.message : String(error)}`);
            continue;
        }
        if (!patchDocuments.length) {
            warnings.push(`Custom patch ${fileLabel} did not contain any YAML documents.`);
            continue;
        }
        for (const patchDocument of patchDocuments) {
            if (!isPlainObject(patchDocument)) {
                errors.push(`Custom patch ${fileLabel} contains a document that is not a YAML mapping.`);
                continue;
            }
            if (!patchDocument.kind) {
                errors.push(`Custom patch ${fileLabel} has a document with no "kind"; it cannot be matched to a base manifest resource.`);
                continue;
            }
            let targetIndex: number;
            try {
                targetIndex = findPatchTargetIndex(documents, patchDocument, fileLabel);
            } catch (error) {
                errors.push(error instanceof Error ? error.message : String(error));
                continue;
            }
            const kind = String(patchDocument.kind);
            const name = patchDocument.metadata?.name ? String(patchDocument.metadata.name) : null;
            if (targetIndex >= 0) {
                documents[targetIndex] = deepMergePatch(documents[targetIndex], patchDocument);
                applied.push({ path: fileLabel, kind, name, action: 'merged' });
            } else {
                documents.push(patchDocument);
                warnings.push(`Custom patch ${fileLabel} (${kind}${name ? `/${name}` : ''}) did not match an existing resource in the base manifest; it was added as a new resource.`);
                applied.push({ path: fileLabel, kind, name, action: 'appended' });
            }
        }
    }
    return applied;
}

export function planDocuments(documents: any[], model: string, machine: JsonRecord, cluster: JsonRecord | null, requested: JsonRecord = {}) {
    const patches: JsonRecord[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const modelEstimate = estimateModel(model);
    const clusterAccelerators = cluster
        ? Number(cluster.accelerator?.count || 0)
            || Object.values(cluster.allocatable?.accelerators || {}).reduce((sum: number, value) => sum + Number(value), 0)
        : 0;
    const clusterDevices: JsonRecord[] = cluster?.accelerator?.devices || [];
    const normalizePciAddress = (value: unknown) => String(value || '').trim().toLowerCase();
    const clusterPciAddresses = new Set(clusterDevices.map((device) => normalizePciAddress(device.pciAddress)).filter(Boolean));
    const configuredDevices = String(process.env.PRISM_GPU_PCI_ALLOWLIST || '').split(',').map((item) => item.trim()).filter(Boolean);
    const targetNode = String(process.env.PRISM_K8S_TARGET_NODE || '').trim();
    const clusterNodeNames = new Set((cluster?.nodes || []).map((node: JsonRecord) => String(node.name || '')).filter(Boolean));
    if (cluster && targetNode && clusterNodeNames.size && !clusterNodeNames.has(targetNode)) {
        errors.push(`Selected cluster does not contain configured target node ${targetNode}; choose the cluster that owns the configured GPU allowlist.`);
    }
    // ResourceSlice discovery is a separate Kubernetes API call from node discovery and may
    // transiently fail or return no device attributes while a cluster session is otherwise
    // healthy. An empty PCI inventory is not evidence that every configured card is absent.
    // Trust the launcher's node-scoped allowlist in that case; when inventory is available,
    // continue to reject any real mismatch.
    const hasPciInventory = clusterPciAddresses.size > 0;
    const invalidConfiguredDevices = hasPciInventory
        ? configuredDevices.filter((address) => !clusterPciAddresses.has(normalizePciAddress(address)))
        : [];
    if (cluster && hasPciInventory && invalidConfiguredDevices.length) {
        errors.push(`Configured GPU PCI address(es) are not present in the selected cluster: ${invalidConfiguredDevices.join(', ')}`);
    }
    if (cluster && configuredDevices.length && !hasPciInventory) {
        warnings.push(`Kubernetes did not return DRA PCI-address inventory; using the ${configuredDevices.length}-device allowlist pinned to ${targetNode || 'the Prism target node'}.`);
    }
    const validConfiguredDevices = hasPciInventory
        ? configuredDevices.filter((address) => clusterPciAddresses.has(normalizePciAddress(address)))
        : configuredDevices;
    const availableAccelerators = validConfiguredDevices.length || clusterAccelerators || Number(machine.accelerator?.count || 0);
    const claimCountByRole: Record<string, number> = {};
    let guideReplicas = 0;
    let plannedReplicas = 0;
    let tensorParallelSize = 1;
    const tensorParallelSizeByRole: Record<string, number> = {};
    const guideReplicasByRole: Record<string, number> = {};
    const plannedReplicasByRole: Record<string, number> = {};
    let acceleratorsPerReplica = 0;
    let cpuPerReplica = 0;
    let memoryPerReplicaGiB = 0;
    const modelSource = String(requested.modelSource || (requested.modelPath ? 'shared-path' : 'huggingface'));
    const modelHostPath = String(requested.modelPath || '').trim();
    if (modelHostPath && (!path.posix.isAbsolute(modelHostPath) || modelHostPath.split('/').includes('..') || /[\r\n]/.test(modelHostPath))) {
        errors.push('Shared model path must be an absolute worker-node path without .. segments or newlines.');
    }
    // A Model Cache storage volume of kind nfs/dynamic-pvc has no hostPath:
    // it is backed by an already-provisioned PVC (see storage_mount.py on the
    // Python side, which every actual Deploy provider resolves the same way).
    // This preview renderer has no Kubernetes client of its own, so the PVC
    // claim name is supplied directly by the caller (already fetched from the
    // Storage API) instead of being looked up here.
    const modelPvcClaimName = String(requested.modelPvcClaimName || '').trim();
    const modelUsesPvc = modelSource === 'auto-cache' && Boolean(modelPvcClaimName);
    const modelArgument = modelSource === 'shared-path' && modelHostPath ? '/model-cache' : model;
    // Only genuinely dual-role guides (prefill AND decode as independent workloads) send
    // role-specific overrides (prefillReplicas/decodeTensorParallelSize/...). Single-role guides
    // that happen to label their sole Deployment/ResourceClaimTemplate 'decode' or 'prefill' for
    // other reasons (e.g. tiered-prefix-cache) must still honor the flat replicas/tensorParallelSize
    // the user actually requested instead of silently falling back to the guide's hardcoded defaults.
    const isDualRoleGuide = requested.guide === 'pd-disaggregation';

    const replace = (container: JsonRecord, key: string | number, value: any, pointer: string, reason: string) => {
        if (container[key] === value) return;
        patches.push({ op: 'replace', path: pointer, from: container[key], value, reason });
        container[key] = value;
    };
    const resourceRole = (value: JsonRecord, fallback = 'serving') => {
        const labelRole = String(value.metadata?.labels?.['llm-d.ai/role'] || '').toLowerCase();
        const resourceName = String(value.metadata?.name || '').toLowerCase();
        if (labelRole === 'prefill' || resourceName.includes('prefill')) return 'prefill';
        if (labelRole === 'decode' || resourceName.includes('decode')) return 'decode';
        return fallback;
    };
    documents.forEach((document, documentIndex) => {
        if (document?.kind !== 'ResourceClaimTemplate') return;
        const role = resourceRole(document);
        const requestedTp = Number(requested[`${role}TensorParallelSize`] || ((role === 'serving' || !isDualRoleGuide) ? requested.tensorParallelSize : 0));
        const requests = document.spec?.spec?.devices?.requests || [];
        if (!requests.length) errors.push(`ResourceClaimTemplate ${document.metadata?.name || documentIndex} has no DRA device requests.`);
        for (let requestIndex = 0; requestIndex < requests.length; requestIndex += 1) {
            const exactly = requests[requestIndex]?.exactly;
            if (!exactly) {
                errors.push(`ResourceClaimTemplate ${document.metadata?.name || documentIndex} uses an unsupported DRA request shape.`);
                continue;
            }
            const deviceClassName = String(exactly.deviceClassName || '');
            if (cluster && deviceClassName && !cluster.deviceClasses?.includes(deviceClassName)) {
                errors.push(`DRA device class ${deviceClassName} is not available in the selected cluster.`);
            }
            if (requestedTp > 0 && Number(exactly.count) !== requestedTp) {
                replace(exactly, 'count', requestedTp, `/documents/${documentIndex}/spec/spec/devices/requests/${requestIndex}/exactly/count`, 'match accelerator claim to requested tensor parallel size');
            }
            const claimCount = requestedTp > 0 ? requestedTp : Number(exactly.count || 0);
            claimCountByRole[role] = Math.max(claimCountByRole[role] || 0, claimCount);
            if (validConfiguredDevices.length) {
                const attributeDomain = String(cluster?.accelerator?.devices?.[0]?.driver || 'gpu.intel.com');
                const selectors = [{ cel: { expression: `device.attributes[${JSON.stringify(attributeDomain)}].pciAddress in [${validConfiguredDevices.map((item) => JSON.stringify(item)).join(', ')}]` } }];
                replace(exactly, 'selectors', selectors, `/documents/${documentIndex}/spec/spec/devices/requests/${requestIndex}/exactly/selectors`, 'restrict allocation to configured devices present in the selected cluster');
            }
        }
    });
    const walk = (value: any, pointer = '', inheritedRole = 'serving') => {
        if (Array.isArray(value)) {
            value.forEach((item, index) => {
                if (typeof item === 'string') {
                    let next = item;
                    // Discrete "--model=X" / "--model-path=X" flag style.
                    next = next.replace(/(--model(?:-path)?(?:=|\s+))[^\s]+/i, `$1${modelArgument}`);
                    // Heredoc / inline-script style (e.g. `command: [bash, -c]` with a single
                    // multi-line "exec vllm serve \\\n  <model> \\\n  --flag ..." string): the
                    // model is a bare positional argument right after "serve", not a --model flag,
                    // so the regex above never matches it and the guide's hardcoded model/flags
                    // silently survive even when the user picked a different model/topology.
                    next = next.replace(/(\bserve\b\s*(?:\\\s*\r?\n\s*)?)([^\s\\]+)/, (match, prefix, token) => (
                        /^[\w.-]+\/[\w./-]+$/.test(token) ? `${prefix}${modelArgument}` : match
                    ));
                    const requestedTp = Number(requested[`${inheritedRole}TensorParallelSize`] || ((inheritedRole === 'serving' || !isDualRoleGuide) ? requested.tensorParallelSize : 0));
                    const tpPattern = /(--(?:tensor-parallel-size|tensor_parallel_size|tp_size)(?:=|\s+))(\d+)/i;
                    const tpMatch = next.match(tpPattern);
                    if (requestedTp > 0) {
                        if (tpMatch) next = next.replace(tpPattern, `$1${requestedTp}`);
                        tensorParallelSize = requestedTp;
                        tensorParallelSizeByRole[inheritedRole] = requestedTp;
                    } else if (tpMatch) {
                        tensorParallelSize = Number(tpMatch[1]);
                        tensorParallelSizeByRole[inheritedRole] = tensorParallelSize;
                    }
                    // Only the bash script containing the vLLM invocation may receive
                    // appended flags. The same traversal also visits command entries such
                    // as "/bin/bash" and "-c", which must remain exact executable tokens.
                    if (/\bvllm\s+serve\b/i.test(next)) {
                        if (Number(requested.maxModelLen) > 0) next = setShellArgument(next, 'max-model-len', Number(requested.maxModelLen));
                        if (Number(requested.maxNumSeqs) > 0) {
                            next = next.replace(/--max-num-seq(?:=|\s+)/i, '--max-num-seqs=');
                            next = setShellArgument(next, 'max-num-seqs', Number(requested.maxNumSeqs));
                        }
                        if (Number(requested.gpuMemoryUtilization) > 0 && Number(requested.gpuMemoryUtilization) <= 1) {
                            next = setShellArgument(next, 'gpu-memory-utilization', Number(requested.gpuMemoryUtilization));
                        }
                    }
                    if (next !== item) replace(value, index, next, `${pointer}/${index}`, 'replace guide model/runtime parameters');
                } else walk(item, `${pointer}/${index}`, inheritedRole);
            });
            return;
        }
        if (!value || typeof value !== 'object') return;
        const currentRole = resourceRole(value, inheritedRole);
        if (value.kind === 'Deployment' && value.spec) {
            if (Number(value.spec.progressDeadlineSeconds || 0) < 1800) {
                replace(value.spec, 'progressDeadlineSeconds', 1800, `${pointer}/spec/progressDeadlineSeconds`, 'allow XPU DRA allocation and model initialization to complete');
            }
            const role = currentRole;
            const guideCount = Number(value.spec.replicas || 1);
            guideReplicas += guideCount;
            guideReplicasByRole[role] = (guideReplicasByRole[role] || 0) + guideCount;
            const containers = value.spec.template?.spec?.containers || [];
            let perReplica = 0;
            let deploymentCpu = 0;
            let deploymentMemory = 0;
            for (const container of containers) {
                if (container.name === 'modelserver' && requested.runtimeImage) {
                    replace(container, 'image', String(requested.runtimeImage), `${pointer}/spec/template/spec/containers/${containers.indexOf(container)}/image`, 'apply selected runtime image');
                }
                if (container.name === 'modelserver' && Array.isArray(container.env)) {
                    for (const item of container.env) {
                        if (item?.valueFrom?.secretKeyRef?.name === 'llm-d-hf-token') item.valueFrom.secretKeyRef.optional = true;
                    }
                }
                if (container.name === 'modelserver' && (modelHostPath || modelUsesPvc)) {
                    const podSpec = value.spec.template?.spec || {};
                    const volumes = Array.isArray(podSpec.volumes) ? podSpec.volumes : [];
                    if (!Array.isArray(podSpec.volumes)) podSpec.volumes = volumes;
                    const existingVolume = volumes.find((item: JsonRecord) => item?.name === 'model-cache');
                    const volumeSource = modelUsesPvc
                        ? { persistentVolumeClaim: { claimName: modelPvcClaimName } }
                        : { hostPath: { path: modelHostPath, type: 'DirectoryOrCreate' } };
                    if (existingVolume) {
                        delete existingVolume.hostPath;
                        delete existingVolume.persistentVolumeClaim;
                        Object.assign(existingVolume, volumeSource);
                    } else volumes.push({ name: 'model-cache', ...volumeSource });
                    const mounts = Array.isArray(container.volumeMounts) ? container.volumeMounts : [];
                    if (!Array.isArray(container.volumeMounts)) container.volumeMounts = mounts;
                    if (!mounts.some((item: JsonRecord) => item?.name === 'model-cache')) mounts.push({ name: 'model-cache', mountPath: '/model-cache', readOnly: modelSource === 'shared-path' });
                    if (modelSource === 'auto-cache') {
                        const environment = Array.isArray(container.env) ? container.env : [];
                        if (!Array.isArray(container.env)) container.env = environment;
                        const hfHome = environment.find((item: JsonRecord) => item?.name === 'HF_HOME');
                        if (hfHome) hfHome.value = '/model-cache';
                        else environment.push({ name: 'HF_HOME', value: '/model-cache' });
                        const disableXet = environment.find((item: JsonRecord) => item?.name === 'HF_HUB_DISABLE_XET');
                        if (disableXet) disableXet.value = '1';
                        else environment.push({ name: 'HF_HUB_DISABLE_XET', value: '1' });
                    } else if (Array.isArray(container.env)) {
                        container.env = container.env.filter((item: JsonRecord) => item?.valueFrom?.secretKeyRef?.name !== 'llm-d-hf-token');
                    }
                }
                const proxyVariables = [
                    ['HTTP_PROXY', process.env.HTTP_PROXY || process.env.http_proxy],
                    ['HTTPS_PROXY', process.env.HTTPS_PROXY || process.env.https_proxy],
                    ['NO_PROXY', process.env.NO_PROXY || process.env.no_proxy],
                ].filter((entry) => entry[1]);
                if (proxyVariables.length) {
                    const env = Array.isArray(container.env) ? container.env : [];
                    if (!Array.isArray(container.env)) replace(container, 'env', env, `${pointer}/spec/template/spec/containers/${containers.indexOf(container)}/env`, 'add runtime environment');
                    for (const [name, proxyValue] of proxyVariables) {
                        const existing = env.find((item: JsonRecord) => item?.name === name);
                        if (existing) replace(existing, 'value', proxyValue, `${pointer}/spec/template/spec/containers/${containers.indexOf(container)}/env/${env.indexOf(existing)}/value`, 'apply deployment network proxy');
                        else {
                            env.push({ name, value: proxyValue });
                            patches.push({ op: 'add', path: `${pointer}/spec/template/spec/containers/${containers.indexOf(container)}/env/-`, value: { name, value: proxyValue }, reason: 'apply deployment network proxy' });
                        }
                    }
                }
                const limits = container.resources?.limits || container.resources?.requests || {};
                const accelerator = acceleratorResource(limits);
                if (accelerator) perReplica += accelerator[1];
                deploymentCpu += quantityNumber(limits.cpu);
                deploymentMemory += quantityNumber(limits.memory);
            }
            const initContainers = value.spec.template?.spec?.initContainers || [];
            for (const container of initContainers) {
                if (container.name === 'routing-proxy' && requested.guide === 'pd-disaggregation') {
                    replace(container, 'image', PD_ROUTING_PROXY_IMAGE, `${pointer}/spec/template/spec/initContainers/${initContainers.indexOf(container)}/image`, 'pin routing proxy to the Guide release');
                    if (container.imagePullPolicy === 'Always') {
                        replace(container, 'imagePullPolicy', 'IfNotPresent', `${pointer}/spec/template/spec/initContainers/${initContainers.indexOf(container)}/imagePullPolicy`, 'avoid mutable nightly proxy pulls');
                    }
                    if (Array.isArray(container.args)) setArgument(container.args, 'vllm-port', 8200);
                }
            }
            perReplica = Math.max(perReplica, claimCountByRole[role] || claimCountByRole.serving || 0);
            acceleratorsPerReplica = Math.max(acceleratorsPerReplica, perReplica);
            cpuPerReplica = Math.max(cpuPerReplica, deploymentCpu);
            memoryPerReplicaGiB = Math.max(memoryPerReplicaGiB, deploymentMemory);
            const requestedReplicas = Number(requested[`${role}Replicas`] || ((role === 'serving' || !isDualRoleGuide) ? requested.replicas : 0));
            let capacity = Number.POSITIVE_INFINITY;
            if (availableAccelerators > 0 && perReplica > 0) capacity = Math.min(capacity, Math.floor(availableAccelerators / perReplica));
            const availableCpu = cluster?.allocatable?.cpu || machine.cpu?.logicalCores;
            const availableMemory = cluster?.allocatable?.memoryGiB || machine.memoryGiB;
            if (deploymentCpu > 0) capacity = Math.min(capacity, Math.floor(availableCpu / deploymentCpu));
            if (deploymentMemory > 0) capacity = Math.min(capacity, Math.floor(availableMemory / deploymentMemory));
            if (!Number.isFinite(capacity)) capacity = guideCount;
            capacity = Math.max(0, capacity);
            const plannedCount = requestedReplicas > 0 ? Math.min(requestedReplicas, capacity) : Math.min(guideCount, capacity);
            if (requestedReplicas > capacity) warnings.push(`${role} replicas were reduced from ${requestedReplicas} to ${plannedCount} to fit selected cluster capacity.`);
            if (plannedCount !== guideCount) replace(value.spec, 'replicas', plannedCount, `${pointer}/spec/replicas`, requestedReplicas > 0 ? 'apply requested topology within cluster capacity' : 'fit detected machine or cluster capacity');
            plannedReplicas += plannedCount;
            plannedReplicasByRole[role] = (plannedReplicasByRole[role] || 0) + plannedCount;
        }
        for (const [key, child] of Object.entries(value)) {
            if (key === 'model' && typeof child === 'string') replace(value, key, modelArgument, `${pointer}/${key}`, modelHostPath ? 'serve selected shared model directory' : 'replace guide model');
            else if (key === 'llm-d.ai/model' && typeof child === 'string') replace(value, key, model.split('/').pop(), `${pointer}/${key}`, 'update model label');
            else {
                if (key === 'args' && Array.isArray(child) && value.name === 'modelserver') {
                    // Guides that run the model server via `command: [bash, -c]` pack the whole
                    // invocation into a single multi-line script string instead of discrete args
                    // (e.g. tiered-prefix-cache). Model/TP/etc are rewritten in-place inside that
                    // string by the array-string-item branch below (via the recursive walk(child,
                    // ...) call), so appending extra flags here would just add inert bash
                    // positional arguments that vLLM never sees.
                    const isHeredocScript = child.some((item) => typeof item === 'string' && item.includes('\n'));
                    const modelIndex = child.findIndex((item) => typeof item === 'string' && !item.startsWith('-') && !item.startsWith('.') && /^[\w.-]+\/[\w./-]+$/.test(item));
                    if (modelIndex >= 0) replace(child, modelIndex, modelArgument, `${pointer}/args/${modelIndex}`, modelHostPath ? 'serve selected shared model directory' : 'replace guide model');
                    const role = currentRole;
                    const requestedTp = Number(requested[`${role}TensorParallelSize`] || ((role === 'serving' || !isDualRoleGuide) ? requested.tensorParallelSize : 0));
                    if (requestedTp > 0 && !isHeredocScript) {
                        const tpIndex = child.findIndex((item) => typeof item === 'string' && /^--(?:tensor-parallel-size|tensor_parallel_size)(?:=|$)/.test(item));
                        if (tpIndex >= 0) replace(child, tpIndex, `--tensor-parallel-size=${requestedTp}`, `${pointer}/args/${tpIndex}`, 'apply requested tensor parallel size');
                        else if (requestedTp > 1) {
                            child.push(`--tensor-parallel-size=${requestedTp}`);
                            patches.push({ op: 'add', path: `${pointer}/args/-`, value: `--tensor-parallel-size=${requestedTp}`, reason: 'apply requested tensor parallel size' });
                        }
                        tensorParallelSize = requestedTp;
                        tensorParallelSizeByRole[role] = requestedTp;
                    }
                    if (!isHeredocScript) {
                        if (Number(requested.maxModelLen) > 0) setArgument(child, 'max-model-len', Number(requested.maxModelLen));
                        if (Number(requested.maxNumSeqs) > 0) setArgument(child, 'max-num-seqs', Number(requested.maxNumSeqs));
                        if (Number(requested.gpuMemoryUtilization) > 0 && Number(requested.gpuMemoryUtilization) <= 1) {
                            setArgument(child, 'gpu-memory-utilization', Number(requested.gpuMemoryUtilization));
                        }
                    }
                }
                walk(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, currentRole);
            }
        }
    };
    documents.forEach((document, index) => walk(document, `/documents/${index}`));
    if (!guideReplicas) warnings.push('No Deployment replica field was found; replica capacity was inherited from the guide unchanged.');
    if (!availableAccelerators) warnings.push('No local or Kubernetes accelerator was detected; accelerator requests were inherited from the guide and replicas were limited only by CPU/RAM.');
    for (const [role, claimCount] of Object.entries(claimCountByRole)) {
        const roleTp = tensorParallelSizeByRole[role];
        if (roleTp && claimCount && roleTp !== claimCount) warnings.push(`${role} TP=${roleTp}, while the manifest requests ${claimCount} accelerator(s) per replica.`);
    }
    if (tensorParallelSize > 1 && !Object.keys(claimCountByRole).length) errors.push(`Requested TP=${tensorParallelSize}, but the selected Guide has no usable DRA ResourceClaimTemplate.`);
    const reportedAcceleratorMemory = Number(cluster?.accelerator?.memoryGiB || machine.accelerator?.memoryGiB || 0);
    const acceleratorMemory = reportedAcceleratorMemory || knownAcceleratorMemoryGiB(
        cluster?.accelerator?.model || machine.accelerator?.model
    );
    const acceleratorMemorySource = reportedAcceleratorMemory ? 'cluster-reported' : acceleratorMemory ? 'known-model-fallback' : null;
    if (acceleratorMemorySource === 'known-model-fallback') {
        warnings.push(`Accelerator memory was not reported by DRA; using the known ${acceleratorMemory} GiB capacity for ${cluster?.accelerator?.model || machine.accelerator?.model}.`);
    }
    const recommendedTensorParallelSize = modelEstimate.estimatedWeightMemoryGiB && acceleratorMemory
        ? Math.max(1, Math.ceil(modelEstimate.estimatedWeightMemoryGiB / (acceleratorMemory * 0.9)))
        : null;
    const hasDisaggregatedRequest = requested.guide === 'pd-disaggregation';
    if (recommendedTensorParallelSize) {
        const requestedRoles = hasDisaggregatedRequest
            ? [['prefill', Number(requested.prefillTensorParallelSize || tensorParallelSizeByRole.prefill || 1)], ['decode', Number(requested.decodeTensorParallelSize || tensorParallelSizeByRole.decode || 1)]] as const
            : [['serving', Number(requested.tensorParallelSize || tensorParallelSize)]] as const;
        for (const [role, roleTp] of requestedRoles) {
            const label = hasDisaggregatedRequest ? `${role[0].toUpperCase()}${role.slice(1)} TP` : 'TP';
            const availableMemory = acceleratorMemory * roleTp;
            if (roleTp < recommendedTensorParallelSize) errors.push(`${label}=${roleTp} is too small for the estimated ${modelEstimate.estimatedWeightMemoryGiB} GiB model footprint on ${acceleratorMemory} GiB accelerators. Recommended TP is at least ${recommendedTensorParallelSize}.`);
            else if (modelEstimate.estimatedWeightMemoryGiB > availableMemory) errors.push(`Estimated model weight memory ${modelEstimate.estimatedWeightMemoryGiB} GiB exceeds ${label}=${roleTp} accelerator memory ${availableMemory} GiB.`);
        }
    } else warnings.push(modelEstimate.assumption);
    const requestedAccelerators = hasDisaggregatedRequest
        ? Number(requested.prefillReplicas || 0) * Number(requested.prefillTensorParallelSize || 0)
            + Number(requested.decodeReplicas || 0) * Number(requested.decodeTensorParallelSize || 0)
        : Number(requested.replicas || 0) * Number(requested.tensorParallelSize || 0);
    if (availableAccelerators && requestedAccelerators > availableAccelerators) {
        errors.push(`Requested topology needs ${requestedAccelerators} accelerators, but only ${availableAccelerators} are available to Prism.`);
    }
    if (cluster && !cluster.preflightPassed) errors.push('Kubernetes preflight did not pass.');
    return {
        documents,
        planningPatch: patches,
        validation: { status: errors.length ? 'invalid' : warnings.length ? 'warnings' : 'valid', errors, warnings },
        summary: {
            guideReplicas,
            plannedReplicas: plannedReplicas || guideReplicas || null,
            tensorParallelSize,
            tensorParallelSizeByRole,
            guideReplicasByRole,
            plannedReplicasByRole,
            acceleratorsPerReplica,
            cpuPerReplica,
            memoryPerReplicaGiB,
            availableAccelerators,
            acceleratorSource: validConfiguredDevices.length ? 'validated-pci-allowlist' : cluster?.accelerator?.source || 'machine-discovery',
            selectedDevicePciAddresses: validConfiguredDevices,
            modelEstimate,
            modelSource: modelHostPath
                ? { mode: modelSource, path: modelHostPath, id: model }
                : modelUsesPvc
                    ? { mode: modelSource, pvcClaimName: modelPvcClaimName, id: model }
                    : { mode: 'huggingface', id: model },
            acceleratorMemoryGiB: acceleratorMemory || null,
            acceleratorMemorySource,
            recommendedTensorParallelSize,
            maxRecommendedReplicas: availableAccelerators && (recommendedTensorParallelSize || tensorParallelSize)
                ? Math.floor(availableAccelerators / (recommendedTensorParallelSize || tensorParallelSize))
                : null,
            requestedAccelerators,
        },
    };
}

function deploymentContract(documents: any[], guide: string): JsonRecord {
    const deployments = documents.filter((item) => item?.kind === 'Deployment' && item.metadata?.name);
    if (!deployments.length) throw Object.assign(new Error('Generated Guide YAML contains no Deployment'), { status: 422 });
    const readinessDeployments = deployments.map((item) => String(item.metadata.name));
    let service = documents.find((item) => item?.kind === 'Service' && item.metadata?.name && item.spec?.ports?.length);
    if (!service) {
        const serving = deployments.find((item) => ['decode', 'serving'].includes(String(item.metadata?.labels?.['llm-d.ai/role'] || ''))) || deployments[0];
        const containerPort = serving.spec?.template?.spec?.containers?.flatMap((container: JsonRecord) => container.ports || [])
            .find((port: JsonRecord) => Number(port.containerPort) > 0);
        const port = Number(containerPort?.containerPort || 8000);
        service = {
            apiVersion: 'v1',
            kind: 'Service',
            metadata: { name: `${guide}-modelserver`, labels: { 'llm-d.ai/guide': guide } },
            spec: {
                selector: serving.spec?.selector?.matchLabels || serving.spec?.template?.metadata?.labels || {},
                ports: [{ name: 'http', port, targetPort: containerPort?.name || port }],
            },
        };
        documents.push(service);
    }
    const endpointPort = Number(service.spec.ports[0].port);
    return {
        readinessDeployments,
        endpoint: { protocol: 'http', serviceName: String(service.metadata.name), port: endpointPort },
    };
}

export function selectManifestPaths(paths: string[], guide: string, accelerator: string, requestedModelServer: string, requestedVariant = '') {
    let modelServer = requestedModelServer;
    let prefix = `guides/${guide}/modelserver/${accelerator}/${modelServer}/`;
    let matching = paths.filter((item) => item.startsWith(prefix));
    if (!matching.length) throw Object.assign(new Error('No official YAML manifests match the selected guide, accelerator, and model server'), { status: 404 });
    let normalizedVariant = requestedVariant.trim().replace(/^\/+|\/+$/g, '');
    if (normalizedVariant && (normalizedVariant.split('/').includes('..') || !/^[A-Za-z0-9._/-]+$/.test(normalizedVariant))) {
        throw Object.assign(new Error('Guide variant path is invalid'), { status: 400 });
    }
    const explicitVariantPrefix = `${prefix}${normalizedVariant}/`;
    if (normalizedVariant && !matching.some((item) => item.startsWith(explicitVariantPrefix))) {
        const alternatePrefix = `guides/${guide}/modelserver/${accelerator}/${normalizedVariant}/`;
        const alternateMatching = paths.filter((item) => item.startsWith(alternatePrefix));
        const alternateRoots = alternateMatching.filter((item) => !item.slice(alternatePrefix.length).includes('/'));
        if (alternateRoots.length) {
            modelServer = normalizedVariant;
            prefix = alternatePrefix;
            matching = alternateMatching;
            normalizedVariant = '';
        }
    }
    const relative = matching.map((item) => item.slice(prefix.length));
    const roots = relative.filter((item) => !item.includes('/'));
    const variant = normalizedVariant || (roots.length ? '.' : relative.some((item) => item.startsWith('base/')) ? 'base' : relative[0].split('/')[0]);
    const selected = matching.filter((item) => variant === '.' ? !item.slice(prefix.length).includes('/') : item.startsWith(`${prefix}${variant}/`));
    if (!selected.length) throw Object.assign(new Error(`No official YAML manifests match Guide variant ${variant}`), { status: 404 });
    const guidePath = variant === '.' ? prefix.slice(0, -1) : `${prefix}${variant}`;
    return { modelServer, variant, selected, guidePath };
}

export async function loadManifests(guide: string, accelerator: string, modelServer: string, requestedVariant = '') {
    const cache = await getCatalog();
    const selection = selectManifestPaths(cache.paths, guide, accelerator, modelServer, requestedVariant);
    modelServer = selection.modelServer;
    const { variant, selected, guidePath } = selection;
    const cacheKey = cache.localRoot ? null : JSON.stringify([GITHUB_REPOSITORY, cache.commit, guidePath, variant, modelServer]);
    return loadCachedManifest(cacheKey, async () => {
        const kustomizeSource = cache.localRoot
            ? path.join(cache.localRoot, guidePath)
            : `https://github.com/${GITHUB_REPOSITORY}//${guidePath}?ref=${encodeURIComponent(cache.commit)}`;
        const [files, { stdout: rendered }] = await Promise.all([
            cache.localRoot
                ? Promise.resolve(selected.map((manifestPath) => ({
                    path: manifestPath,
                    content: fs.readFileSync(path.join(cache.localRoot!, manifestPath), 'utf8'),
                })))
                : Promise.all(selected.map(async (manifestPath) => ({
                    path: manifestPath,
                    content: await fetchText(githubContentUrl(GITHUB_REPOSITORY, manifestPath, cache.commit), 'application/vnd.github.raw+json'),
                }))),
            execFileAsync('kubectl', ['kustomize', kustomizeSource], { encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }),
        ]);
        if (!rendered) {
            throw Object.assign(new Error('Could not render the selected official guide with kubectl kustomize'), { status: 502 });
        }
        return {
            modelServer,
            variant,
            files,
            rendered,
            source: { repository: GITHUB_REPOSITORY, requestedRef: GITHUB_REF, commit: cache.commit },
        };
    });
}

function normalizedRepository(value: string): string {
    const trimmed = value.trim().replace(/\/$/, '').replace(/\.git$/, '');
    const match = trimmed.match(/^(?:https:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i);
    if (!match) throw Object.assign(new Error('Remote repository must be a GitHub owner/repository name or https://github.com/owner/repository URL'), { status: 400 });
    return match[1];
}

function normalizedRepositoryPath(value: string): string {
    const normalized = value.trim().replace(/^\/+/, '').replace(/\\/g, '/');
    if (!normalized || normalized.split('/').includes('..')) {
        throw Object.assign(new Error('Repository YAML path must be a relative path without .. segments'), { status: 400 });
    }
    return normalized;
}

async function loadRemoteManifest(source: JsonRecord): Promise<ManifestSet> {
    const repository = normalizedRepository(String(source.repository || ''));
    const requestedRef = String(source.ref || source.branch || 'main').trim();
    const manifestPath = normalizedRepositoryPath(String(source.path || ''));
    const hasInvalidRefCharacter = Array.from(requestedRef)
        .some((character) => /\s/.test(character) || character.charCodeAt(0) <= 0x1f);
    if (!requestedRef || hasInvalidRefCharacter) {
        throw Object.assign(new Error('Remote branch/ref is invalid'), { status: 400 });
    }
    const refPayload = JSON.parse(await fetchText(`${GITHUB_API}/repos/${repository}/commits/${encodeURIComponent(requestedRef)}`)) as JsonRecord;
    const commit = String(refPayload.sha || '');
    if (!/^[0-9a-f]{40}$/.test(commit)) throw Object.assign(new Error('Remote branch/ref could not be resolved to a commit'), { status: 404 });
    const content = await fetchText(
        githubContentUrl(repository, manifestPath, commit),
        'application/vnd.github.raw+json',
    );
    const fileName = path.posix.basename(manifestPath).toLowerCase();
    const kustomizePath = ['kustomization.yaml', 'kustomization.yml'].includes(fileName)
        ? path.posix.dirname(manifestPath)
        : null;
    const rendered = kustomizePath
        ? commandOutput('kubectl', ['kustomize', `https://github.com/${repository}//${kustomizePath}?ref=${commit}`], 60_000)
        : content;
    return {
        variant: 'custom-remote',
        files: [{ path: manifestPath, content }],
        rendered,
        source: { repository, requestedRef, commit },
    };
}

function allowedLocalRoots(): string[] {
    const configured = process.env.PRISM_GUIDE_LOCAL_ROOTS
        || [process.env.LLM_D_ROOT, process.cwd()].filter(Boolean).join(path.delimiter);
    return configured.split(path.delimiter).filter(Boolean).map((item) => path.resolve(item));
}

function loadLocalManifest(source: JsonRecord): ManifestSet {
    const requestedPath = path.resolve(String(source.path || '').trim());
    const allowed = allowedLocalRoots();
    if (!allowed.some((root) => requestedPath === root || requestedPath.startsWith(`${root}${path.sep}`))) {
        throw Object.assign(new Error(`Local YAML path must be under an allowed root: ${allowed.join(', ')}`), { status: 403 });
    }
    if (!fs.existsSync(requestedPath)) throw Object.assign(new Error('Local YAML/Kustomize path does not exist'), { status: 404 });
    const stat = fs.statSync(requestedPath);
    const kustomization = stat.isDirectory()
        ? ['kustomization.yaml', 'kustomization.yml'].map((name) => path.join(requestedPath, name)).find((item) => fs.existsSync(item) && fs.statSync(item).isFile())
        : ['kustomization.yaml', 'kustomization.yml'].includes(path.basename(requestedPath).toLowerCase()) ? requestedPath : null;
    const inputFile = kustomization || requestedPath;
    if (!fs.statSync(inputFile).isFile() || !/\.ya?ml$/i.test(inputFile)) {
        throw Object.assign(new Error('Local source must be a YAML file or a directory containing kustomization.yaml'), { status: 400 });
    }
    const content = fs.readFileSync(inputFile, 'utf8');
    const rendered = kustomization ? commandOutput('kubectl', ['kustomize', path.dirname(kustomization)], 60_000) : content;
    const gitRoot = commandOutput('git', ['-C', path.dirname(inputFile), 'rev-parse', '--show-toplevel']);
    const gitCommit = commandOutput('git', ['-C', path.dirname(inputFile), 'rev-parse', 'HEAD']);
    const commit = /^[0-9a-f]{40}$/.test(gitCommit) ? gitCommit : crypto.createHash('sha1').update(rendered).digest('hex');
    return {
        variant: 'custom-local',
        files: [{ path: inputFile, content }],
        rendered,
        source: { repository: gitRoot || path.dirname(inputFile), requestedRef: String(source.ref || 'working-tree'), commit },
    };
}

async function loadSelectedManifests(guide: string, accelerator: string, modelServer: string, source: JsonRecord, variant = ''): Promise<ManifestSet> {
    const mode = String(source.mode || 'official');
    if (mode === 'local') return loadLocalManifest(source);
    if (mode === 'remote') return loadRemoteManifest(source);
    if (mode !== 'official') throw Object.assign(new Error('Guide source mode must be official, local, or remote'), { status: 400 });
    return loadManifests(guide, accelerator, modelServer, variant);
}

guidePlanningRouter.get('/api/guide-planning/catalog', async (_req, res) => {
    try {
        const { catalog } = await getCatalog();
        return res.json({ repository: GITHUB_REPOSITORY, ref: GITHUB_REF, guides: catalog });
    } catch (error) {
        return res.status(502).json({ error: error instanceof Error ? error.message : 'Could not load official llm-d guide catalog' });
    }
});

guidePlanningRouter.post('/api/guide-planning/prepare', async (req, res) => {
    try {
        const { guide, accelerator, modelServer, guideVariant = '' } = req.body || {};
        if (![guide, accelerator, modelServer].every((value) => typeof value === 'string' && value.trim())) {
            return res.status(400).json({ error: 'Guide, accelerator and model server are required' });
        }
        const source = await loadManifests(guide, accelerator, modelServer, String(guideVariant));
        return res.json({ ready: true, commit: source.source.commit });
    } catch {
        // A prefetch failure is non-fatal; an explicit plan will retry it.
        return res.status(502).json({ error: 'Guide preparation failed; retry when generating configuration' });
    }
});

guidePlanningRouter.post('/api/guide-planning/plan', async (req, res) => {
    const started = performance.now();
    const timings: Record<string, number> = {};
    const measure = async <T,>(name: string, work: () => Promise<T>): Promise<T> => {
        const began = performance.now();
        try { return await work(); }
        finally { timings[name] = Math.round(performance.now() - began); }
    };
    const timingHeader = () => {
        timings.total = Math.round(performance.now() - started);
        res.setHeader('Server-Timing', Object.entries(timings).map(([name, duration]) => `${name};dur=${duration}`).join(', '));
    };
    try {
        const guide = String(req.body?.guide || '').trim();
        const accelerator = String(req.body?.accelerator || '').trim();
        const modelServer = String(req.body?.modelServer || '').trim();
        const model = String(req.body?.model || '').trim();
        if (!guide || !accelerator || !modelServer || !model) return res.status(400).json({ error: 'Guide, accelerator, model server, and model are required' });
        const environment = req.body?.environment || {};
        const clusterSessionId = String(req.body?.clusterSessionId || '').trim();
        const kubernetesMode = ['auto', 'required', 'disabled'].includes(environment.kubernetesMode)
            ? environment.kubernetesMode
            : 'auto';
        const remote = environment.mode === 'remote'
            ? await discoverRemoteEnvironment(environment.target, environment.credentials)
            : null;
        const sessionKubeconfig = remote || kubernetesMode === 'disabled' || !clusterSessionId
            ? null
            : clusterSessionKubeconfig(clusterSessionId);
        if (!remote && kubernetesMode !== 'disabled' && clusterSessionId && !sessionKubeconfig) {
            throw Object.assign(new Error('The selected cluster session is no longer active'), { status: 409 });
        }
        const guideSource = req.body?.source && typeof req.body.source === 'object' ? req.body.source : { mode: 'official' };
        const guideVariant = String(req.body?.guideVariant || '').trim();
        const [manifestSet, detectedCluster] = await Promise.all([
            measure('guide_source', () => loadSelectedManifests(guide, accelerator, modelServer, guideSource, guideVariant)),
            measure('cluster_checks', () => kubernetesMode === 'disabled' ? Promise.resolve(null) : remote ? Promise.resolve(remote.cluster) : discoverLocalCluster(sessionKubeconfig)),
        ]);
        const detectedMachine = remote?.machine || machineProfile(!detectedCluster);
        if (kubernetesMode === 'required' && !detectedCluster?.preflightPassed) {
            throw Object.assign(new Error('No accessible Kubernetes cluster was found in the selected machine\'s current kubectl context'), { status: 400 });
        }
        const cluster = kubernetesMode === 'disabled' ? null : detectedCluster;
        const machine = cluster?.accelerator
            ? { ...detectedMachine, accelerator: cluster.accelerator }
            : detectedMachine;
        const renderingStarted = performance.now();
        const documents: any[] = [];
        yaml.loadAll(manifestSet.rendered, (document) => { if (document) documents.push(document); });
        const planned = planDocuments(documents, model, machine, cluster, req.body || {});
        // Custom patches are applied only to this request's in-memory documents, strictly
        // after the standard planning pass, and are never written to the guide catalog or
        // any file on disk — so guides/plans that don't attach customPatches (including
        // Evaluation runs of other guides) are completely unaffected.
        const customPatches = Array.isArray(req.body?.customPatches) ? req.body.customPatches : [];
        const appliedCustomPatches = customPatches.length
            ? applyCustomPatches(planned.documents, customPatches, planned.validation.errors, planned.validation.warnings)
            : [];
        if (customPatches.length) {
            planned.validation.status = planned.validation.errors.length ? 'invalid' : planned.validation.warnings.length ? 'warnings' : 'valid';
        }
        const deployment = deploymentContract(planned.documents, guide);
        const plannedYaml = planned.documents.map((document) => yaml.dump(document, { noRefs: true, lineWidth: 120 })).join('---\n');
        const status = cluster?.preflightPassed && !planned.validation.errors.length ? 'VERIFIED' : 'PLANNED';
        timings.render = Math.round(performance.now() - renderingStarted);
        timingHeader();
        return res.json({
            status,
            timings,
            source: { ...manifestSet.source, guide, accelerator, modelServer: manifestSet.modelServer || modelServer, variant: manifestSet.variant, files: manifestSet.files.map((file) => file.path) },
            environment: { machineMode: environment.mode === 'remote' ? 'remote' : 'current', kubernetesMode, kubernetesDetected: Boolean(detectedCluster?.preflightPassed), clusterSessionId: clusterSessionId || null },
            baseManifest: manifestSet.files.map((file) => ({ path: file.path, content: file.content })),
            machineProfile: machine,
            clusterProfile: cluster,
            modelConfig: planned.summary.modelEstimate,
            planningPatch: planned.planningPatch,
            appliedCustomPatches,
            plannedDeployment: { format: 'yaml', content: plannedYaml },
            deployment,
            validation: planned.validation,
            summary: planned.summary,
        });
    } catch (error) {
        const status = typeof error === 'object' && error && 'status' in error ? Number((error as JsonRecord).status) : 500;
        const message = error instanceof Error ? error.message : 'Guide planning failed';
        console.error('[Guide Planning]', message);
        timingHeader();
        return res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
    }
});
