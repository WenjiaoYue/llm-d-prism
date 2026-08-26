// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

import express from 'express';
import yaml from 'js-yaml';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { clusterSessionKubeconfig } from './clusterSession.ts';
import { executeRemoteInspection } from './remoteDeploy.ts';

/* YAML manifests and Kubernetes discovery responses are intentionally schema-dynamic. */
/* eslint-disable @typescript-eslint/no-explicit-any */

export const guidePlanningRouter = express.Router();

const GITHUB_REPOSITORY = process.env.LLM_D_GUIDES_REPOSITORY || 'llm-d/llm-d';
const GITHUB_REF = process.env.LLM_D_GUIDES_REF || 'main';
const GITHUB_API = 'https://api.github.com';
const RAW_GITHUB = 'https://raw.githubusercontent.com';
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

let catalogCache: { expiresAt: number; paths: string[]; catalog: CatalogEntry[] } | null = null;

function githubHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'llm-d-prism' };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    return headers;
}

function curlText(url: string): string {
    const args = ['-fsSL', '--max-time', '30', '-H', 'Accept: application/vnd.github+json', '-H', 'User-Agent: llm-d-prism'];
    if (process.env.GITHUB_TOKEN) args.push('-H', `Authorization: Bearer ${process.env.GITHUB_TOKEN}`);
    args.push(url);
    return execFileSync('curl', args, { encoding: 'utf8', timeout: 35_000, stdio: ['ignore', 'pipe', 'ignore'] });
}

async function fetchText(url: string): Promise<string> {
    try {
        const response = await fetch(url, { headers: githubHeaders() });
        if (!response.ok) throw Object.assign(new Error(`Official llm-d guide request failed (${response.status})`), { status: response.status });
        return response.text();
    } catch (error) {
        try { return curlText(url); } catch { throw error; }
    }
}

async function loadGuidePaths(): Promise<string[]> {
    try {
        const url = `${GITHUB_API}/repos/${GITHUB_REPOSITORY}/git/trees/${encodeURIComponent(GITHUB_REF)}?recursive=1`;
        let payload: JsonRecord;
        try {
            const response = await fetch(url, { headers: githubHeaders() });
            if (!response.ok) throw new Error(`GitHub tree returned ${response.status}`);
            payload = await response.json() as JsonRecord;
        } catch {
            payload = JSON.parse(curlText(url)) as JsonRecord;
        }
        const paths = Array.isArray(payload.tree) ? payload.tree
            .filter((item: JsonRecord) => item.type === 'blob' && /^guides\/[^/]+\/modelserver\/.+\.ya?ml$/i.test(String(item.path)))
            .map((item: JsonRecord) => String(item.path)) : [];
        return paths.length ? paths : FALLBACK_PATHS;
    } catch (error) {
        console.warn('[Guide Planning] Using fallback catalog:', error instanceof Error ? error.message : error);
        return FALLBACK_PATHS;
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
    const paths = await loadGuidePaths();
    catalogCache = { expiresAt: Date.now() + CATALOG_TTL_MS, paths, catalog: catalogFromPaths(paths) };
    return catalogCache;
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

function machineProfile(): JsonRecord {
    return {
        hostname: os.hostname(),
        platform: `${os.type()} ${os.release()} ${os.arch()}`,
        cpu: { model: os.cpus()[0]?.model || 'unknown', logicalCores: os.cpus().length },
        memoryGiB: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        accelerator: parseAccelerators(),
    };
}

function kubectlJson(kubeconfig: string | null, args: string[]): JsonRecord | null {
    const output = commandOutput('kubectl', [...(kubeconfig ? ['--kubeconfig', kubeconfig] : []), ...args], 12_000);
    if (!output) return null;
    try { return JSON.parse(output); } catch { return null; }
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
            if (/gpu|gaudi|xpu|tpu/i.test(resource)) totals.accelerators[resource] = (totals.accelerators[resource] || 0) + quantityNumber(value);
        }
    }
    return {
        version: version.serverVersion?.gitVersion,
        nodes: nodeProfiles,
        allocatable: totals,
        deviceClasses: (deviceClasses?.items || []).map((item: JsonRecord) => item.metadata?.name),
        resourceSlices: (resourceSlices?.items || []).map((item: JsonRecord) => ({ name: item.metadata?.name, nodeName: item.spec?.nodeName, driver: item.spec?.driver })),
        preflightPassed: true,
    };
}

function discoverLocalCluster(kubeconfig: string | null = null): JsonRecord | null {
    const version = kubectlJson(kubeconfig, ['version', '-o', 'json']);
    const nodes = kubectlJson(kubeconfig, ['get', 'nodes', '-o', 'json']);
    if (!version || !nodes) return null;
    return clusterProfile(
        version,
        nodes,
        kubectlJson(kubeconfig, ['get', 'deviceclasses.resource.k8s.io', '-o', 'json']),
        kubectlJson(kubeconfig, ['get', 'resourceslices.resource.k8s.io', '-o', 'json']),
    );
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

function acceleratorResource(resources: JsonRecord): [string, number] | null {
    for (const [name, value] of Object.entries(resources || {})) {
        if (/gpu|gaudi|xpu|tpu/i.test(name)) return [name, Number(value) || 0];
    }
    return null;
}

function planDocuments(documents: any[], model: string, machine: JsonRecord, cluster: JsonRecord | null, requested: JsonRecord = {}) {
    const patches: JsonRecord[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const modelEstimate = estimateModel(model);
    const clusterAccelerators = cluster ? Object.values(cluster.allocatable?.accelerators || {}).reduce((sum: number, value) => sum + Number(value), 0) : 0;
    const availableAccelerators = clusterAccelerators || Number(machine.accelerator?.count || 0);
    let guideReplicas = 0;
    let plannedReplicas = 0;
    let tensorParallelSize = 1;
    let acceleratorsPerReplica = 0;
    let cpuPerReplica = 0;
    let memoryPerReplicaGiB = 0;

    const replace = (container: JsonRecord, key: string | number, value: any, pointer: string, reason: string) => {
        if (container[key] === value) return;
        patches.push({ op: 'replace', path: pointer, from: container[key], value, reason });
        container[key] = value;
    };
    const walk = (value: any, pointer = '', inheritedRole = 'serving') => {
        if (Array.isArray(value)) {
            value.forEach((item, index) => {
                if (typeof item === 'string') {
                    let next = item;
                    next = next.replace(/(--model(?:-path)?(?:=|\s+))[^\s]+/i, `$1${model}`);
                    const tpMatch = next.match(/--(?:tensor-parallel-size|tensor_parallel_size|tp_size)(?:=|\s+)(\d+)/i);
                    if (tpMatch) tensorParallelSize = Number(tpMatch[1]);
                    if (next !== item) replace(value, index, next, `${pointer}/${index}`, 'replace guide model');
                } else walk(item, `${pointer}/${index}`, inheritedRole);
            });
            return;
        }
        if (!value || typeof value !== 'object') return;
        const resourceName = String(value.metadata?.name || '').toLowerCase();
        const currentRole = resourceName.includes('prefill') ? 'prefill' : resourceName.includes('decode') ? 'decode' : inheritedRole;
        if (value.kind === 'ResourceClaimTemplate') {
            const requestedTp = Number(requested[`${currentRole}TensorParallelSize`] || (currentRole === 'serving' ? requested.tensorParallelSize : 0));
            const requests = value.spec?.spec?.devices?.requests || [];
            for (let index = 0; index < requests.length; index += 1) {
                const exactly = requests[index]?.exactly;
                if (requestedTp > 0 && exactly && Number(exactly.count) !== requestedTp) {
                    replace(exactly, 'count', requestedTp, `${pointer}/spec/spec/devices/requests/${index}/exactly/count`, 'match accelerator claim to tensor parallel size');
                }
            }
        }
        if (value.kind === 'Deployment' && value.spec) {
            const role = currentRole;
            guideReplicas += Number(value.spec.replicas || 1);
            const containers = value.spec.template?.spec?.containers || [];
            let perReplica = 0;
            let deploymentCpu = 0;
            let deploymentMemory = 0;
            for (const container of containers) {
                const limits = container.resources?.limits || container.resources?.requests || {};
                const accelerator = acceleratorResource(limits);
                if (accelerator) perReplica += accelerator[1];
                deploymentCpu += quantityNumber(limits.cpu);
                deploymentMemory += quantityNumber(limits.memory);
            }
            acceleratorsPerReplica = Math.max(acceleratorsPerReplica, perReplica);
            cpuPerReplica = Math.max(cpuPerReplica, deploymentCpu);
            memoryPerReplicaGiB = Math.max(memoryPerReplicaGiB, deploymentMemory);
            const guideCount = Number(value.spec.replicas || 1);
            const requestedReplicas = Number(requested[`${role}Replicas`] || (role === 'serving' ? requested.replicas : 0));
            let capacity = guideCount;
            if (availableAccelerators > 0 && perReplica > 0) capacity = Math.min(capacity, Math.floor(availableAccelerators / perReplica));
            const availableCpu = cluster?.allocatable?.cpu || machine.cpu?.logicalCores;
            const availableMemory = cluster?.allocatable?.memoryGiB || machine.memoryGiB;
            if (deploymentCpu > 0) capacity = Math.min(capacity, Math.floor(availableCpu / deploymentCpu));
            if (deploymentMemory > 0) capacity = Math.min(capacity, Math.floor(availableMemory / deploymentMemory));
            capacity = Math.max(1, capacity);
            const plannedCount = requestedReplicas > 0 ? Math.min(requestedReplicas, capacity) : capacity;
            if (plannedCount !== guideCount) replace(value.spec, 'replicas', plannedCount, `${pointer}/spec/replicas`, requestedReplicas > 0 ? 'apply requested topology within cluster capacity' : 'fit detected machine or cluster capacity');
            plannedReplicas += plannedCount;
        }
        for (const [key, child] of Object.entries(value)) {
            if (key === 'model' && typeof child === 'string') replace(value, key, model, `${pointer}/${key}`, 'replace guide model');
            else if (key === 'llm-d.ai/model' && typeof child === 'string') replace(value, key, model.split('/').pop(), `${pointer}/${key}`, 'update model label');
            else {
                if (key === 'args' && Array.isArray(child)) {
                    const modelIndex = child.findIndex((item) => typeof item === 'string' && !item.startsWith('-') && !item.startsWith('.') && /^[\w.-]+\/[\w./-]+$/.test(item));
                    if (modelIndex >= 0) replace(child, modelIndex, model, `${pointer}/args/${modelIndex}`, 'replace guide model');
                    const role = currentRole;
                    const requestedTp = Number(requested[`${role}TensorParallelSize`] || (role === 'serving' ? requested.tensorParallelSize : 0));
                    if (requestedTp > 0) {
                        const tpIndex = child.findIndex((item) => typeof item === 'string' && /^--(?:tensor-parallel-size|tensor_parallel_size)(?:=|$)/.test(item));
                        if (tpIndex >= 0) replace(child, tpIndex, `--tensor-parallel-size=${requestedTp}`, `${pointer}/args/${tpIndex}`, 'apply requested tensor parallel size');
                        tensorParallelSize = requestedTp;
                    }
                }
                walk(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, currentRole);
            }
        }
    };
    documents.forEach((document, index) => walk(document, `/documents/${index}`));
    if (!guideReplicas) warnings.push('No Deployment replica field was found; replica capacity was inherited from the guide unchanged.');
    if (!availableAccelerators) warnings.push('No local or Kubernetes accelerator was detected; accelerator requests were inherited from the guide and replicas were limited only by CPU/RAM.');
    if (acceleratorsPerReplica && tensorParallelSize !== acceleratorsPerReplica) warnings.push(`Guide TP=${tensorParallelSize}, while the manifest requests ${acceleratorsPerReplica} accelerator(s) per replica.`);
    if (modelEstimate.estimatedWeightMemoryGiB && machine.accelerator?.memoryGiB) {
        const availableMemory = machine.accelerator.memoryGiB * tensorParallelSize;
        if (modelEstimate.estimatedWeightMemoryGiB > availableMemory) errors.push(`Estimated model weight memory ${modelEstimate.estimatedWeightMemoryGiB} GiB exceeds TP=${tensorParallelSize} accelerator memory ${availableMemory} GiB.`);
    } else warnings.push(modelEstimate.assumption);
    if (cluster && !cluster.preflightPassed) errors.push('Kubernetes preflight did not pass.');
    return {
        documents,
        planningPatch: patches,
        validation: { status: errors.length ? 'invalid' : warnings.length ? 'warnings' : 'valid', errors, warnings },
        summary: { guideReplicas, plannedReplicas: plannedReplicas || guideReplicas || null, tensorParallelSize, acceleratorsPerReplica, cpuPerReplica, memoryPerReplicaGiB, availableAccelerators, modelEstimate },
    };
}

async function loadManifests(guide: string, accelerator: string, modelServer: string) {
    const cache = await getCatalog();
    const prefix = `guides/${guide}/modelserver/${accelerator}/${modelServer}/`;
    const matching = cache.paths.filter((item) => item.startsWith(prefix));
    if (!matching.length) throw Object.assign(new Error('No official YAML manifests match the selected guide, accelerator, and model server'), { status: 404 });
    const relative = matching.map((item) => item.slice(prefix.length));
    const roots = relative.filter((item) => !item.includes('/'));
    const variant = roots.length ? '.' : relative.some((item) => item.startsWith('base/')) ? 'base' : relative[0].split('/')[0];
    const selected = matching.filter((item) => variant === '.' ? !item.slice(prefix.length).includes('/') : item.startsWith(`${prefix}${variant}/`));
    const files = await Promise.all(selected.map(async (manifestPath) => ({
        path: manifestPath,
        content: await fetchText(`${RAW_GITHUB}/${GITHUB_REPOSITORY}/${GITHUB_REF}/${manifestPath}`),
    })));
    const guidePath = variant === '.' ? prefix.slice(0, -1) : `${prefix}${variant}`;
    const remoteKustomizeUrl = `https://github.com/${GITHUB_REPOSITORY}//${guidePath}?ref=${encodeURIComponent(GITHUB_REF)}`;
    const rendered = commandOutput('kubectl', ['kustomize', remoteKustomizeUrl], 60_000);
    if (!rendered) {
        throw Object.assign(new Error('Could not render the selected official guide with kubectl kustomize'), { status: 502 });
    }
    return { variant, files, rendered };
}

guidePlanningRouter.get('/api/guide-planning/catalog', async (_req, res) => {
    try {
        const { catalog } = await getCatalog();
        return res.json({ repository: GITHUB_REPOSITORY, ref: GITHUB_REF, guides: catalog });
    } catch (error) {
        return res.status(502).json({ error: error instanceof Error ? error.message : 'Could not load official llm-d guide catalog' });
    }
});

guidePlanningRouter.post('/api/guide-planning/plan', async (req, res) => {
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
        const [manifestSet, localMachine] = await Promise.all([loadManifests(guide, accelerator, modelServer), Promise.resolve(remote ? null : machineProfile())]);
        const machine = remote?.machine || localMachine!;
        const detectedCluster = kubernetesMode === 'disabled' ? null : remote ? remote.cluster : discoverLocalCluster(sessionKubeconfig);
        if (kubernetesMode === 'required' && !detectedCluster?.preflightPassed) {
            throw Object.assign(new Error('No accessible Kubernetes cluster was found in the selected machine\'s current kubectl context'), { status: 400 });
        }
        const cluster = kubernetesMode === 'disabled' ? null : detectedCluster;
        const documents: any[] = [];
        yaml.loadAll(manifestSet.rendered, (document) => { if (document) documents.push(document); });
        const planned = planDocuments(documents, model, machine, cluster, req.body || {});
        const plannedYaml = planned.documents.map((document) => yaml.dump(document, { noRefs: true, lineWidth: 120 })).join('---\n');
        const status = cluster?.preflightPassed && !planned.validation.errors.length ? 'VERIFIED' : 'PLANNED';
        return res.json({
            status,
            source: { repository: GITHUB_REPOSITORY, ref: GITHUB_REF, guide, accelerator, modelServer, variant: manifestSet.variant, files: manifestSet.files.map((file) => file.path) },
            environment: { machineMode: environment.mode === 'remote' ? 'remote' : 'current', kubernetesMode, kubernetesDetected: Boolean(detectedCluster?.preflightPassed), clusterSessionId: clusterSessionId || null },
            baseManifest: manifestSet.files.map((file) => ({ path: file.path, content: file.content })),
            machineProfile: machine,
            clusterProfile: cluster,
            modelConfig: planned.summary.modelEstimate,
            planningPatch: planned.planningPatch,
            plannedDeployment: { format: 'yaml', content: plannedYaml },
            validation: planned.validation,
            summary: planned.summary,
        });
    } catch (error) {
        const status = typeof error === 'object' && error && 'status' in error ? Number((error as JsonRecord).status) : 500;
        const message = error instanceof Error ? error.message : 'Guide planning failed';
        console.error('[Guide Planning]', message);
        return res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
    }
});
