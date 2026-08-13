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

// Deploy Workflow — each pipeline stage is its own Prism page/tab. The left app
// navigation IS the pipeline; walking the deploy flow means navigating between
// these stage tabs, each guiding to the next. Shared state lives in
// WorkflowContext; missing backends are mocked (see mockBackend.js).

import React from 'react';
import {
    Target, Search, FlaskConical, Repeat, DollarSign, Sparkles, Rocket,
    CheckCircle2, Circle, Loader2, ArrowRight, ArrowLeft, Cpu, ChevronRight, ChevronDown,
    Database, WandSparkles, History, Upload, FileText, Code2, Pencil, Eye, Copy, Check,
    KeyRound, Network, ShieldCheck,
} from 'lucide-react';
import { WellLitHeader, Panel, Button, Badge, StatusChip, Input, Select, Label } from '../ui';
import { cn } from '../../utils/cn';
import { MOCK_MODELS, MOCK_ACCELERATORS, MOCK_MACHINE_TYPES, MOCK_REGISTRY, CANDIDATE_SOURCES } from './mockBackend';
import { useWorkflow, STAGES, stageByView } from './workflowStore';
import RemoteDeploymentTarget from './RemoteDeploymentTarget';
import { fetchHostFingerprint } from './remoteDeployBackend';
import SimulationDashboard from '../SimulationDashboard';

const STAGE_ICON = {
    'define-workload': Target,
    'search-candidates': Search,
    deployment: Rocket,
    benchmark: FlaskConical,
    simulation: Repeat,
    'performance-tco': DollarSign,
};

// "What's faked here" chip, driven by MOCK_REGISTRY so mocks are explicit.
function MockChip({ stepId }) {
    const meta = MOCK_REGISTRY[stepId];
    if (!meta) return null;
    const tone = meta.level === 'real' ? 'success' : meta.level === 'mock' ? 'warning' : meta.level === 'external' || meta.level === 'hybrid' ? 'violet' : 'info';
    const label = meta.level === 'real' ? 'Real backend' : meta.level === 'mock' ? 'Mocked' : meta.level === 'external' ? 'External tab' : meta.level === 'hybrid' ? 'Hybrid' : 'Local only';
    return (
        <span title={`${meta.note}\n\nReal backend: ${meta.realBackend}`}>
            <Badge tone={tone} size="sm" className="cursor-help font-mono">{label}</Badge>
        </span>
    );
}

function StatusText({ status }) {
    const Icon = status === 'done' ? CheckCircle2 : status === 'running' ? Loader2 : Circle;
    return (
        <span className={cn('flex items-center gap-1.5 text-xs font-medium shrink-0',
            status === 'done' ? 'text-emerald-400' : status === 'running' ? 'text-blue-400' : 'text-slate-500')}>
            <Icon className={cn('w-4 h-4', status === 'running' && 'animate-spin')} />
            {status === 'done' ? 'Done' : status === 'running' ? 'Running' : 'Idle'}
        </span>
    );
}

function ConfigurationFileCard({ configuration, recommended, onUpdate }) {
    const [expanded, setExpanded] = React.useState(false);
    let summary = null;
    try {
        const payload = JSON.parse(configuration.payloadText);
        const components = ['serving', 'encode', 'prefill', 'decode']
            .filter((name) => payload[name])
            .map((name) => {
                const tp = Number(payload[name].tp || payload[name].tensor_parallel_size || 1);
                const replicas = Number(payload[name].replicas || 1);
                return { name, tp, replicas, accelerators: tp * replicas };
            });
        summary = {
            type: payload.type || 'configuration',
            model: payload.model,
            accelerators: components.reduce((total, component) => total + component.accelerators, 0),
            components,
        };
    } catch {
        // YAML/manual content remains editable even when a compact JSON summary is unavailable.
    }
    return (
        <div className={cn('rounded-xl border transition-colors', configuration.selected ? 'border-cyan-500/30 bg-cyan-500/5' : 'border-slate-800 bg-slate-950/30')}>
            <div className="flex flex-wrap items-center gap-2 p-3">
                <input type="checkbox" aria-label={`Select ${configuration.name}`} checked={configuration.selected} onChange={(event) => onUpdate({ selected: event.target.checked })} className="accent-cyan-500" />
                <FileText className="w-4 h-4 text-slate-500" />
                <span className="font-mono text-xs text-slate-200">{configuration.name}</span>
                {recommended && <Badge tone="success" size="xs">Recommended</Badge>}
                <Badge tone="neutral" size="xs">{CANDIDATE_SOURCES.find((source) => source.id === configuration.source)?.label || configuration.source}</Badge>
                {summary && <>
                    <Badge tone="info" size="xs">{summary.type}</Badge>
                    <span className="flex items-center gap-1 text-[10px] text-slate-400"><Cpu className="w-3 h-3" />{summary.accelerators} accelerators</span>
                    {summary.components.map((component) => <span key={component.name} className="font-mono text-[10px] text-slate-500">{component.name[0].toUpperCase()} {component.tp}×{component.replicas}</span>)}
                </>}
                <button type="button" onClick={() => setExpanded((value) => !value)} className="ml-auto flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] text-slate-300 hover:border-cyan-500/40 hover:text-cyan-300">
                    <Pencil className="w-3 h-3" /> {expanded ? 'Close editor' : 'Check / Edit'} {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                </button>
            </div>
            {expanded && <div className="border-t border-slate-800 p-3">
                {summary?.model && <p className="mb-2 text-[10px] text-slate-500">Model: <span className="font-mono text-slate-300">{summary.model}</span></p>}
                <textarea value={configuration.payloadText} onChange={(event) => onUpdate({ payloadText: event.target.value })} rows={11} spellCheck={false} className="w-full rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 font-mono text-[11px] text-slate-300 outline-none focus:border-cyan-500/40" />
            </div>}
        </div>
    );
}

function GeneratedConfigurationCard({ candidate, selected, onToggle }) {
    const [expanded, setExpanded] = React.useState(false);
    const [view, setView] = React.useState('deployable');
    const [copied, setCopied] = React.useState(false);
    const views = {
        deployable: {
            label: 'Deployable Configuration',
            value: candidate.deployableConfiguration,
        },
        candidate: {
            label: 'CandidateConfig',
            value: candidate.candidateConfig,
        },
        network: {
            label: 'Backend Network',
            value: candidate.deployableConfiguration?.content?.network,
        },
        file: {
            label: 'Saved File',
            value: candidate.configurationFile,
        },
    };
    const content = JSON.stringify(views[view].value || {}, null, 2);
    const copyContent = async () => {
        await navigator.clipboard.writeText(content);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
    };
    return (
        <div className={cn('rounded-xl border', selected ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-slate-800 bg-slate-900/40')}>
            <div className="flex flex-wrap items-center gap-3 p-3">
                <input type="checkbox" aria-label={`Deploy ${candidate.name}`} disabled={candidate.deployable === false} checked={selected} onChange={onToggle} className="accent-emerald-500" />
                <Badge tone={candidate.family === 'Predictive' ? 'violet' : candidate.family === 'Existing / User' ? 'success' : 'info'} size="xs">{candidate.sourceLabel}</Badge>
                <span className="font-mono text-sm text-slate-200">{candidate.name}</span>
                <Badge tone="success" size="xs">{candidate.deployableConfiguration?.format || 'rendered'}</Badge>
                <span className="text-xs text-slate-500 flex items-center gap-1"><Cpu className="w-3 h-3" />{candidate.totalGpus} accelerators</span>
                {candidate.encodeTp && <span className="text-xs font-mono text-slate-500">E {candidate.encodeTp}×{candidate.encodeReplicas}</span>}
                {candidate.prefillTp > 0 && <span className="text-xs font-mono text-slate-500">P {candidate.prefillTp}×{candidate.prefillReplicas}</span>}
                <span className="text-xs font-mono text-slate-500">D {candidate.decodeTp}×{candidate.decodeReplicas}</span>
                {candidate.configurationFile && <span className="text-[10px] font-mono text-emerald-400">{candidate.configurationFile.path}</span>}
                <button type="button" onClick={() => setExpanded((value) => !value)} className="ml-auto flex items-center gap-1 rounded-md border border-emerald-500/30 px-2 py-1 text-[10px] text-emerald-300 hover:bg-emerald-500/10">
                    <Eye className="w-3 h-3" /> {expanded ? 'Hide generated content' : 'View generated content'}
                </button>
            </div>
            {expanded && <div className="border-t border-slate-800 p-3">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                    {Object.entries(views).map(([key, item]) => (
                        <button key={key} type="button" onClick={() => setView(key)} className={cn('rounded-md px-2.5 py-1 text-[10px] transition-colors', view === key ? 'bg-emerald-500/15 text-emerald-300' : 'text-slate-500 hover:text-slate-300')}>
                            {item.label}
                        </button>
                    ))}
                    <button type="button" onClick={copyContent} className="ml-auto flex items-center gap-1 rounded-md border border-slate-700 px-2 py-1 text-[10px] text-slate-300 hover:border-emerald-500/30">
                        {copied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />} {copied ? 'Copied' : 'Copy'}
                    </button>
                </div>
                <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-950/80 p-3 font-mono text-[11px] leading-relaxed text-slate-300">{content}</pre>
            </div>}
        </div>
    );
}

function ProfileCard({ title, badge, children }) {
    return (
        <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">{title}</h3>
                {badge && <Badge tone={badge === 'VERIFIED' ? 'success' : 'info'} size="xs">{badge}</Badge>}
            </div>
            {children}
        </div>
    );
}

function OfficialGuidePlanning({ ctx }) {
    const {
        workload, setWorkload, st, guideCatalog, guideSelection, setGuideSelection,
        guidePlanningPhase, guidePlanningError, planningResult, handlePlanGuideDeployment, handleUpdatePlannedYaml,
        selectedCandidateIds, setSelectedCandidateIds, remoteTarget, setRemoteTarget,
    } = ctx;
    const [machineMode, setMachineMode] = React.useState('current');
    const [kubernetesMode, setKubernetesMode] = React.useState('auto');
    const [password, setPassword] = React.useState('');
    const [fetchingFingerprint, setFetchingFingerprint] = React.useState(false);
    const [fingerprintError, setFingerprintError] = React.useState('');
    const selectedGuide = guideCatalog?.guides?.find((item) => item.id === guideSelection.guide);
    const accelerators = selectedGuide?.accelerators || [];
    const selectedAccelerator = accelerators.find((item) => item.id === guideSelection.accelerator);
    const modelServers = selectedAccelerator?.modelServers || [];
    const planning = guidePlanningPhase === 'planning';
    const result = planningResult;
    const candidateId = result ? `guide-${guideSelection.guide}-${guideSelection.accelerator}-${guideSelection.modelServer}` : '';
    const remoteReady = remoteTarget.host && remoteTarget.username && remoteTarget.hostFingerprint
        && (remoteTarget.authMethod !== 'key' || remoteTarget.keyPath)
        && (remoteTarget.authMethod !== 'password' || password);

    const selectGuide = (guide) => {
        const nextGuide = guideCatalog?.guides?.find((item) => item.id === guide);
        const accelerator = nextGuide?.accelerators?.[0];
        setGuideSelection({ guide, accelerator: accelerator?.id || '', modelServer: accelerator?.modelServers?.[0]?.id || '' });
    };
    const selectAccelerator = (accelerator) => {
        const nextAccelerator = accelerators.find((item) => item.id === accelerator);
        setGuideSelection({ ...guideSelection, accelerator, modelServer: nextAccelerator?.modelServers?.[0]?.id || '' });
    };
    const updateRemoteTarget = (field, value) => {
        setFingerprintError('');
        setRemoteTarget({ ...remoteTarget, [field]: value });
    };
    const discoverFingerprint = async () => {
        setFetchingFingerprint(true);
        setFingerprintError('');
        try {
            const response = await fetchHostFingerprint(remoteTarget);
            setRemoteTarget({ ...remoteTarget, hostFingerprint: response.fingerprint });
        } catch (error) {
            setFingerprintError(error instanceof Error ? error.message : 'Could not fetch SSH host fingerprint');
        } finally {
            setFetchingFingerprint(false);
        }
    };
    const generateYaml = () => handlePlanGuideDeployment(machineMode === 'remote' ? {
        mode: 'remote',
        kubernetesMode,
        target: remoteTarget,
        credentials: remoteTarget.authMethod === 'password' ? { password } : {},
    } : { mode: 'current', kubernetesMode });

    return (
        <>
            <p className="mb-5 text-sm text-slate-400">
                Start from official llm-d guide YAML, inspect the selected machine and its Kubernetes environment,
                then generate an editable deployment manifest sized for that environment.
            </p>

            <div className="mb-5 grid grid-cols-1 gap-3 lg:grid-cols-4">
                {[
                    ['1', 'Guide Selection', 'Official YAML'], ['2', 'Environment', 'Current or remote machine'],
                    ['3', 'Model Selection', 'Any model ID'], ['4', 'Generated YAML', result?.status || 'Ready to generate'],
                ].map(([number, title, detail]) => (
                    <div key={number} className={cn('rounded-xl border p-3', result && number === '4' ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-slate-800 bg-slate-950/40')}>
                        <div className="mb-1 flex items-center gap-2"><span className="flex h-5 w-5 items-center justify-center rounded-full bg-cyan-500/15 text-[10px] text-cyan-300">{number}</span><span className="text-xs font-semibold text-slate-200">{title}</span></div>
                        <p className="ml-7 text-[10px] text-slate-500">{detail}</p>
                    </div>
                ))}
            </div>

            <ProfileCard title="Step 1 — Guide Selection" badge="Official llm-d">
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    <div><Label>Guide</Label><Select value={guideSelection.guide} disabled={!guideCatalog} onChange={(event) => selectGuide(event.target.value)}>{guideCatalog?.guides?.map((guide) => <option key={guide.id} value={guide.id}>{guide.label}</option>)}</Select></div>
                    <div><Label>Accelerator</Label><Select value={guideSelection.accelerator} disabled={!accelerators.length} onChange={(event) => selectAccelerator(event.target.value)}>{accelerators.map((accelerator) => <option key={accelerator.id} value={accelerator.id}>{accelerator.id}</option>)}</Select></div>
                    <div><Label>Model server</Label><Select value={guideSelection.modelServer} disabled={!modelServers.length} onChange={(event) => setGuideSelection({ ...guideSelection, modelServer: event.target.value })}>{modelServers.map((server) => <option key={server.id} value={server.id}>{server.id}</option>)}</Select></div>
                </div>
                <p className="mt-3 text-[10px] text-slate-500">Source: {guideCatalog?.repository || 'llm-d/llm-d'}@{guideCatalog?.ref || 'main'} / guides / {guideSelection.guide} / modelserver / {guideSelection.accelerator} / {guideSelection.modelServer}</p>
            </ProfileCard>

            <div className="my-3 flex justify-center"><ChevronDown className="h-4 w-4 text-slate-600" /></div>
            <ProfileCard title="Step 2 — Deployment Environment" badge={kubernetesMode === 'required' ? 'Kubernetes required' : kubernetesMode === 'disabled' ? 'Planning only' : 'Auto-detect Kubernetes'}>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <button type="button" onClick={() => setMachineMode('current')} className={cn('rounded-lg border p-3 text-left', machineMode === 'current' ? 'border-cyan-500/40 bg-cyan-500/5' : 'border-slate-800')}><div className="mb-1 flex items-center gap-2 text-xs font-semibold text-slate-300"><Cpu className="h-4 w-4 text-cyan-400" />Current machine</div><p className="text-[10px] text-slate-500">Inspect this Prism host. Its active Kubernetes context is discovered automatically when available.</p></button>
                    <button type="button" onClick={() => setMachineMode('remote')} className={cn('rounded-lg border p-3 text-left', machineMode === 'remote' ? 'border-violet-500/40 bg-violet-500/5' : 'border-slate-800')}><div className="mb-1 flex items-center gap-2 text-xs font-semibold text-slate-300"><Network className="h-4 w-4 text-violet-400" />Another machine</div><p className="text-[10px] text-slate-500">Connect over SSH and inspect CPU, RAM, accelerators, and any Kubernetes cluster configured on that machine.</p></button>
                </div>
                <div className="mt-4 rounded-lg border border-slate-800 bg-slate-900/30 p-3">
                    <Label>Kubernetes usage</Label>
                    <Select value={kubernetesMode} onChange={(event) => setKubernetesMode(event.target.value)}>
                        <option value="auto">Auto-detect — use the machine's current Kubernetes context when available</option>
                        <option value="required">Require Kubernetes — stop if cluster preflight cannot pass</option>
                        <option value="disabled">Planning only — inspect machine resources without Kubernetes</option>
                    </Select>
                    <p className="mt-1 text-[10px] text-slate-500">For a remote machine, Prism uses the current kubectl context of the SSH user. No kubeconfig upload is needed.</p>
                </div>
                {machineMode === 'remote' && <div className="mt-4 rounded-lg border border-violet-500/20 bg-violet-500/5 p-3">
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
                        <div className="md:col-span-2"><Label>Host / IP</Label><Input value={remoteTarget.host} placeholder="gpu-node.example.com" onChange={(event) => updateRemoteTarget('host', event.target.value.trim())} /></div>
                        <div><Label>SSH port</Label><Input type="number" min="1" max="65535" value={remoteTarget.port} onChange={(event) => updateRemoteTarget('port', event.target.value)} /></div>
                        <div><Label>Username</Label><Input autoComplete="username" value={remoteTarget.username} onChange={(event) => updateRemoteTarget('username', event.target.value)} /></div>
                    </div>
                    <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                        <div><Label>Authentication</Label><Select value={remoteTarget.authMethod} onChange={(event) => updateRemoteTarget('authMethod', event.target.value)}><option value="agent">SSH Agent on Prism server</option><option value="key">Private key on Prism server</option><option value="password">One-time password</option></Select></div>
                        {remoteTarget.authMethod === 'key' && <div><Label>Server-side private key path</Label><Input value={remoteTarget.keyPath} placeholder="~/.ssh/id_ed25519" onChange={(event) => updateRemoteTarget('keyPath', event.target.value)} /></div>}
                        {remoteTarget.authMethod === 'password' && <div><Label>SSH password (never saved)</Label><Input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></div>}
                    </div>
                    <div className="mt-3"><Label>SSH host fingerprint</Label><div className="flex gap-2"><Input className="font-mono" value={remoteTarget.hostFingerprint} placeholder="SHA256:…" onChange={(event) => updateRemoteTarget('hostFingerprint', event.target.value.trim())} /><Button type="button" variant="secondary" disabled={fetchingFingerprint || !remoteTarget.host} onClick={discoverFingerprint}>{fetchingFingerprint ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />} Fetch</Button></div></div>
                    <div className="mt-3 flex gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2 text-[10px] text-amber-200/80"><ShieldCheck className="h-4 w-4 shrink-0" />Verify the fingerprint with the machine owner. Credentials are used only for this request.</div>
                    {fingerprintError && <p className="mt-2 text-xs text-red-300">{fingerprintError}</p>}
                </div>}
            </ProfileCard>

            <div className="my-3 flex justify-center"><ChevronDown className="h-4 w-4 text-slate-600" /></div>
            <ProfileCard title="Step 3 — Model Selection">
                <div><Label>Model ID or path</Label><Input value={workload.model} placeholder="Organization/model-name or /path/to/model" onChange={(event) => setWorkload({ ...workload, model: event.target.value })} /><p className="mt-1 text-[10px] text-slate-500">Enter any model identifier; this field is not limited to a preset list.</p></div>
                <div className="mt-4 flex justify-end"><Button disabled={planning || !guideSelection.guide || !guideSelection.accelerator || !guideSelection.modelServer || !workload.model.trim() || (machineMode === 'remote' && !remoteReady)} isLoading={planning} onClick={generateYaml}><WandSparkles className="h-3.5 w-3.5" />Generate deployment YAML</Button></div>
            </ProfileCard>

            {guidePlanningError && <div className="mt-4 rounded-lg border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-xs text-amber-200">{guidePlanningError}</div>}

            {result && <>
                <div className="my-3 flex justify-center"><ChevronDown className="h-4 w-4 text-slate-600" /></div>
                <ProfileCard title="Step 4 — Generated Deployment YAML" badge={result.status}>
                    <div className="mb-3 grid grid-cols-2 gap-2 text-xs md:grid-cols-4">
                        <div><span className="block text-slate-600">Machine</span><span className="text-slate-300">{result.machineProfile?.cpu?.logicalCores} CPU · {result.machineProfile?.memoryGiB} GiB</span></div>
                        <div><span className="block text-slate-600">Accelerator</span><span className="text-slate-300">{result.machineProfile?.accelerator?.count || 0} × {result.machineProfile?.accelerator?.model || 'not detected'}</span></div>
                        <div><span className="block text-slate-600">Guide → planned replicas</span><span className="text-slate-300">{result.summary?.guideReplicas || 'inherited'} → {result.summary?.plannedReplicas || 'inherited'}</span></div>
                        <div><span className="block text-slate-600">Tensor parallelism</span><span className="text-slate-300">TP {result.summary?.tensorParallelSize || 1}</span></div>
                    </div>
                    <div className="mb-3 flex flex-wrap gap-2">{result.source?.files?.map((file) => <Badge key={file} tone="neutral" size="xs">{file.split('/').pop()}</Badge>)}</div>
                    {result.validation?.errors?.map((error) => <p key={error} className="mb-1 text-xs text-red-300">Error: {error}</p>)}
                    {result.validation?.warnings?.map((warning) => <p key={warning} className="mb-1 text-xs text-amber-300">Warning: {warning}</p>)}
                    <div className="mt-3 rounded-lg border border-emerald-500/20 bg-slate-950/70">
                        <div className="flex items-center gap-2 border-b border-slate-800 px-3 py-2"><input type="checkbox" checked={selectedCandidateIds.includes(candidateId)} onChange={(event) => setSelectedCandidateIds(event.target.checked ? [candidateId] : [])} className="accent-emerald-500" /><span className="text-xs text-emerald-300">Use this YAML in the Deployment step</span><Badge tone="neutral" size="xs" className="ml-auto">Editable</Badge></div>
                        <textarea aria-label="Generated deployment YAML" value={result.plannedDeployment?.content || ''} onChange={(event) => handleUpdatePlannedYaml(event.target.value)} rows={24} spellCheck={false} className="w-full resize-y bg-transparent p-3 font-mono text-[10px] leading-relaxed text-slate-300 outline-none" />
                    </div>
                    <p className="mt-2 text-[10px] text-slate-500">The backend resolved model, capacity, replicas, tensor parallelism, and Kubernetes constraints against the official guide. Review or edit this final manifest before deployment.</p>
                </ProfileCard>
            </>}
            {!result && guidePlanningPhase === 'catalog' && <div className="mt-4 flex items-center justify-center gap-2 text-xs text-slate-500"><Loader2 className="h-4 w-4 animate-spin" />Loading official guide catalog…</div>}
            {st('search-candidates') === 'done' && <div className="mt-4 flex items-center gap-2 text-xs text-emerald-400"><CheckCircle2 className="h-4 w-4" />Deployment plan is ready for the Deployment step.</div>}
        </>
    );
}

// ---------------------------------------------------------------------------
// Per-stage body content
// ---------------------------------------------------------------------------
function StageBody({ stageId, ctx }) {
    const {
        workload, setWorkload, st,
        candidateSourceIds, handleToggleCandidateSource, candidateSearchConfig, setCandidateSearchConfig, candidateSearchError,
        sourceConfigurations, updateSourceConfiguration, configurationPhase,
        candidates, selectedCandidateIds, setSelectedCandidateIds,
        deployConfig, setDeployConfig, remoteTarget, setRemoteTarget,
        deployments, activeDeploymentId, setActiveDeploymentId, deployProgress,
        benchmarkRuns, simulationRuns, selectedBenchmarkIds, setSelectedBenchmarkIds, tco, rec,
        handleLoadConfigurations, handleGenerateConfigurations, handleDeploy, handleBenchmark, handleSimulation, handleAnalyze,
        refreshRemoteDeployment, loadRemoteDeploymentLogs, teardownRemote,
    } = ctx;
    const running = (id) => st(id) === 'running';
    const toggle = (items, value, setter) => setter(items.includes(value) ? items.filter((item) => item !== value) : [...items, value]);
    const activeDeployment = deployments.find((deployment) => deployment.id === activeDeploymentId);

    switch (stageId) {
        case 'define-workload':
            return (
                <>
                    <p className="text-sm text-slate-400 mb-4">
                        Define the input conditions and objective for this optimization or evaluation task. These values
                        become shared context for candidate generation, deployment sizing, and performance analysis.
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                        <div>
                            <Label>Model</Label>
                            <Input list="workflow-model-suggestions" value={workload.model} placeholder="Organization/model-name" onChange={(e) => setWorkload({ ...workload, model: e.target.value })} />
                            <datalist id="workflow-model-suggestions">{MOCK_MODELS.map((model) => <option key={model} value={model} />)}</datalist>
                            <p className="text-[10px] text-slate-500 mt-1">Enter any model ID or choose a suggestion.</p>
                        </div>
                        <div>
                            <Label>Accelerator / XPU</Label>
                            <Select value={workload.accelerator} onChange={(e) => setWorkload({ ...workload, accelerator: e.target.value })}>
                                {MOCK_ACCELERATORS.map((a) => <option key={a} value={a}>{a}</option>)}
                            </Select>
                            <p className="text-[10px] text-slate-500 mt-1">Intel XPU options are prioritized.</p>
                        </div>
                        <div>
                            <Label>Concurrency</Label>
                            <Input type="number" value={workload.concurrency} onChange={(e) => setWorkload({ ...workload, concurrency: e.target.value })} />
                        </div>
                        <div>
                            <Label>Input length (ISL, tokens)</Label>
                            <Input type="number" value={workload.isl} onChange={(e) => setWorkload({ ...workload, isl: e.target.value })} />
                        </div>
                        <div>
                            <Label>Output length (OSL, tokens)</Label>
                            <Input type="number" value={workload.osl} onChange={(e) => setWorkload({ ...workload, osl: e.target.value })} />
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                            <div>
                                <Label>SLA TTFT (ms)</Label>
                                <Input type="number" value={workload.ttftMs} onChange={(e) => setWorkload({ ...workload, ttftMs: e.target.value })} />
                            </div>
                            <div>
                                <Label>SLA TPOT (ms)</Label>
                                <Input type="number" value={workload.tpotMs} onChange={(e) => setWorkload({ ...workload, tpotMs: e.target.value })} />
                            </div>
                        </div>
                    </div>
                    <div className="mt-4 flex items-center gap-2 text-xs text-emerald-400"><CheckCircle2 className="w-4 h-4" /> Changes are saved automatically and used by downstream tools.</div>
                </>
            );

        case 'search-candidates':
            return <OfficialGuidePlanning ctx={ctx} />;

        case 'legacy-search-candidates':
            return (
                <>
                    <p className="text-sm text-slate-400 mb-4">
                        Select candidate sources, review or edit one or more configuration files, then click Generate.
                        Resolve, capability check, normalization, validation, and render run automatically after Generate.
                    </p>
                    <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 p-4 mb-5">
                        <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
                            <div>
                                <h3 className="text-sm font-semibold text-blue-200">Model & hardware used for configuration</h3>
                                <p className="text-[10px] text-slate-500 mt-0.5">AIC source discovery and the Generate-time capability check use these values. Change them here, then reload the selected sources.</p>
                            </div>
                            <Badge tone="info" size="xs">Capability target</Badge>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                            <div><Label>Model</Label><Input value={workload.model} onChange={(event) => setWorkload({ ...workload, model: event.target.value })} /></div>
                            <div><Label>Hardware profile</Label><Input value={candidateSearchConfig.aicSystemName} placeholder="b60 / h100_sxm" onChange={(event) => setCandidateSearchConfig({ ...candidateSearchConfig, aicSystemName: event.target.value })} /></div>
                            <div><Label>Serving backend</Label><Select value={candidateSearchConfig.aicBackendName} onChange={(event) => setCandidateSearchConfig({ ...candidateSearchConfig, aicBackendName: event.target.value })}><option value="vllm">vLLM</option><option value="sglang">SGLang</option><option value="trtllm">TRT-LLM</option></Select></div>
                            <div><Label>Available accelerators</Label><Input type="number" min="1" max="64" value={candidateSearchConfig.totalGpus} onChange={(event) => setCandidateSearchConfig({ ...candidateSearchConfig, totalGpus: event.target.value })} /></div>
                        </div>
                        <div className="mt-3 flex justify-end">
                            <Button variant="secondary" size="sm" disabled={!candidateSourceIds.length || configurationPhase === 'loading'} isLoading={configurationPhase === 'loading'} onClick={() => handleLoadConfigurations()}>
                                Reload selected source files
                            </Button>
                        </div>
                    </div>
                    <div className="flex items-center gap-2 mb-3 text-xs font-semibold uppercase tracking-wider text-slate-500"><span className="flex h-5 w-5 items-center justify-center rounded-full bg-cyan-500/15 text-cyan-300">1</span>Select candidate source</div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-5">
                        {['Predictive', 'Search-based', 'Existing / User'].map((family) => (
                            <div key={family} className="rounded-xl border border-slate-800 bg-slate-950/40 p-3">
                                <div className="flex items-center gap-2 mb-3">
                                    {family === 'Predictive' ? <WandSparkles className="w-4 h-4 text-violet-400" /> : family === 'Search-based' ? <Search className="w-4 h-4 text-blue-400" /> : <Database className="w-4 h-4 text-emerald-400" />}
                                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-300">{family}</h3>
                                </div>
                                <div className="space-y-2">
                                    {CANDIDATE_SOURCES.filter((source) => source.family === family).map((source) => (
                                        <label key={source.id} className={cn('block rounded-lg border px-3 py-2 cursor-pointer transition-colors', candidateSourceIds.includes(source.id) ? 'border-cyan-500/40 bg-cyan-500/10' : 'border-slate-800 hover:border-slate-700')}>
                                            <div className="flex items-center gap-2">
                                                <input type="checkbox" checked={candidateSourceIds.includes(source.id)} onChange={() => handleToggleCandidateSource(source.id)} className="accent-cyan-500" />
                                                <span className="text-xs font-medium text-slate-200">{source.label}</span>
                                            </div>
                                            <p className="text-[10px] text-slate-500 mt-1 ml-5">{source.description}</p>
                                        </label>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </div>
                    <div className="mb-5">
                        <div className="flex items-center justify-between gap-3 mb-3">
                            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-500"><span className="flex h-5 w-5 items-center justify-center rounded-full bg-cyan-500/15 text-cyan-300">2</span>View configuration files · Select / Edit</div>
                            <div className="flex items-center gap-2">
                                {configurationPhase === 'loading' && <span className="flex items-center gap-1.5 text-[10px] text-blue-300"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading selected sources…</span>}
                                <Badge tone="info" size="xs">{sourceConfigurations.filter((item) => item.selected).length} selected</Badge>
                            </div>
                        </div>
                        {candidateSourceIds.includes('manual') && sourceConfigurations.some((item) => item.source === 'manual') && (
                            <label className="mb-3 flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-emerald-500/30 bg-emerald-500/5 px-4 py-3 text-xs text-emerald-300 hover:border-emerald-400/50">
                                <Upload className="w-4 h-4" /> Upload YAML to replace the manual configuration
                                <input type="file" accept=".yaml,.yml,text/yaml,application/yaml" className="hidden" onChange={async (event) => { const file = event.target.files?.[0]; const manual = sourceConfigurations.find((item) => item.source === 'manual'); if (!file || !manual) return; updateSourceConfiguration(manual.id, { name: file.name, inputMode: 'yaml', payloadText: await file.text(), selected: true }); event.target.value = ''; }} />
                            </label>
                        )}
                        {sourceConfigurations.length > 0 ? (
                            <div className="space-y-2">
                                {sourceConfigurations.map((configuration, index) => (
                                    <ConfigurationFileCard
                                        key={configuration.id}
                                        configuration={configuration}
                                        recommended={sourceConfigurations.findIndex((item) => item.source === configuration.source) === index}
                                        onUpdate={(updates) => updateSourceConfiguration(configuration.id, updates)}
                                    />
                                ))}
                            </div>
                        ) : configurationPhase !== 'loading' && (
                            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/30 px-4 py-8 text-center text-xs text-slate-500">
                                Select at least one Candidate Source to view its configuration files.
                            </div>
                        )}
                    </div>
                    {candidateSearchError && (
                        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-4 py-3 mb-4 text-xs text-amber-200">
                            <span className="font-semibold">Source availability:</span> {candidateSearchError} Update Model & hardware above and reload, or choose another source.
                        </div>
                    )}
                    {candidates && (
                        <div className="space-y-2 mb-4 border-t border-slate-800 pt-4">
                            <div className="flex justify-between text-xs text-slate-500"><span className="flex items-center gap-2"><span className="flex h-5 w-5 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-300">3</span>CandidateConfig(s) → Rendered deployable configurations</span><span>{selectedCandidateIds.length} selected for deployment</span></div>
                            {candidates.map((c) => (
                                <GeneratedConfigurationCard
                                    key={c.id}
                                    candidate={c}
                                    selected={selectedCandidateIds.includes(c.id)}
                                    onToggle={() => toggle(selectedCandidateIds, c.id, setSelectedCandidateIds)}
                                />
                            ))}
                        </div>
                    )}
                    <div className="flex justify-end">
                        <Button variant={st('search-candidates') === 'done' ? 'secondary' : 'primary'} disabled={running('search-candidates') || !sourceConfigurations.some((item) => item.selected)} isLoading={configurationPhase === 'generating'} onClick={handleGenerateConfigurations}>
                            <Code2 className="w-3.5 h-3.5" /> {candidates ? 'Generate again' : 'Generate'}
                        </Button>
                    </div>
                </>
            );

        case 'deployment':
            return (
                <>
                    <p className="text-sm text-slate-400 mb-4">Select one or more candidate configurations, choose the exact machine and XPU target, then deploy them as separate services. Switch between deployed services below to inspect status.</p>

                    <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 mb-4">
                        <div className="flex items-center justify-between gap-3 mb-3"><div><h3 className="text-sm font-semibold text-slate-200">1. Select configurations</h3><p className="text-[10px] text-slate-500 mt-0.5">Each selected configuration becomes its own service on the same hardware target.</p></div><Badge tone="info" size="xs">{selectedCandidateIds.length} selected</Badge></div>
                        {candidates?.length ? <div className="grid grid-cols-1 md:grid-cols-2 gap-2">{candidates.map((candidate) => <label key={candidate.id} className={cn('rounded-lg border px-3 py-2 cursor-pointer transition-colors', selectedCandidateIds.includes(candidate.id) ? 'border-cyan-500/40 bg-cyan-500/10' : 'border-slate-800 hover:border-slate-700')}><div className="flex items-center gap-2"><input type="checkbox" className="accent-cyan-500" checked={selectedCandidateIds.includes(candidate.id)} onChange={() => toggle(selectedCandidateIds, candidate.id, setSelectedCandidateIds)} /><span className="font-mono text-xs text-slate-200">{candidate.name}</span><Badge tone="neutral" size="xs" className="ml-auto">{candidate.sourceLabel}</Badge></div><p className="text-[10px] text-slate-500 mt-1 ml-5">Topology requires {candidate.totalGpus} cards</p></label>)}</div> : <p className="text-xs text-slate-500">No candidates yet. Continue with a standalone service or generate candidates first.</p>}
                    </div>

                    <div className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 mb-4">
                        <h3 className="text-sm font-semibold text-slate-200 mb-3">2. Choose deployment target</h3>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-3"><div><Label>Service name prefix</Label><Input value={deployConfig.name} onChange={(e) => setDeployConfig({ ...deployConfig, name: e.target.value })} /></div><div><Label>Namespace</Label><Input value={deployConfig.namespace} onChange={(e) => setDeployConfig({ ...deployConfig, namespace: e.target.value })} /></div><div><Label>Deployment transport</Label><Select value="remote-ssh" disabled><option value="remote-ssh">Remote machine (real SSH)</option></Select></div></div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mb-3"><div><Label>Machine type</Label><Select value={deployConfig.machineType} onChange={(e) => { const machine = MOCK_MACHINE_TYPES.find((item) => item.id === e.target.value); setDeployConfig({ ...deployConfig, machineType: e.target.value, gpusPerNode: Math.min(Number(deployConfig.gpusPerNode), machine?.maxCards || 8) }); }}>{MOCK_MACHINE_TYPES.map((machine) => <option key={machine.id} value={machine.id}>{machine.label} · {machine.detail}</option>)}</Select></div><div><Label>Accelerator / XPU</Label><Select value={deployConfig.accelerator} onChange={(e) => setDeployConfig({ ...deployConfig, accelerator: e.target.value })}>{MOCK_ACCELERATORS.filter((accelerator) => deployConfig.cluster !== 'remote-ssh' || /^Intel Data Center GPU/.test(accelerator)).map((accelerator) => <option key={accelerator}>{accelerator}</option>)}</Select></div></div>
                        <div className="grid grid-cols-3 gap-3">{[['nodes', 'Machine count'], ['gpusPerNode', 'Cards / machine'], ['replicas', 'Service replicas']].map(([field, label]) => <div key={field}><Label>{label}</Label><Input type="number" min="1" disabled={deployConfig.cluster === 'remote-ssh' && field === 'nodes'} max={field === 'gpusPerNode' ? MOCK_MACHINE_TYPES.find((machine) => machine.id === deployConfig.machineType)?.maxCards : undefined} value={deployConfig[field]} onChange={(e) => setDeployConfig({ ...deployConfig, [field]: e.target.value })} /></div>)}</div>
                        <div className="mt-3 rounded-lg border border-cyan-500/20 bg-cyan-500/5 px-3 py-2 flex flex-wrap items-center gap-2 text-xs text-slate-400"><Cpu className="w-4 h-4 text-cyan-400" /><span>{deployConfig.nodes} × {MOCK_MACHINE_TYPES.find((machine) => machine.id === deployConfig.machineType)?.label}</span><span className="text-slate-600">·</span><span>{deployConfig.gpusPerNode} × {deployConfig.accelerator} per machine</span><span className="text-slate-600">·</span><span className="text-cyan-300">{Number(deployConfig.nodes) * Number(deployConfig.gpusPerNode)} total cards per service</span></div>
                        <RemoteDeploymentTarget
                            target={remoteTarget}
                            setTarget={setRemoteTarget}
                            onDeploy={handleDeploy}
                            deploying={running('deployment')}
                            serviceCount={selectedCandidateIds.length || 1}
                            activeDeployment={activeDeployment}
                            onRefresh={refreshRemoteDeployment}
                            onLogs={loadRemoteDeploymentLogs}
                            onTeardown={teardownRemote}
                        />
                    </div>

                    {deployProgress && running('deployment') && <div className="rounded-xl border border-blue-500/20 bg-blue-500/5 p-4 mb-4"><div className="flex justify-between text-xs text-slate-400 mb-1"><span>{deployProgress.phase}</span><span>{deployProgress.serviceCount > 1 && `Service ${deployProgress.serviceIndex}/${deployProgress.serviceCount} · `}{deployProgress.pct}%</span></div><div className="h-1.5 rounded-full bg-slate-800 overflow-hidden"><div className="h-full bg-blue-500 transition-all" style={{ width: `${deployProgress.pct}%` }} /></div></div>}

                    <div className="border-t border-slate-800 pt-4"><div className="flex items-center gap-2 mb-3 text-sm font-semibold text-slate-300"><History className="w-4 h-4" /> Deployment status</div>{deployments.length ? <><div className="flex gap-2 overflow-x-auto pb-2 mb-3">{deployments.map((deployment) => <button key={deployment.id} onClick={() => setActiveDeploymentId(deployment.id)} className={cn('shrink-0 rounded-lg border px-3 py-2 text-left transition-colors', deployment.id === activeDeploymentId ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-slate-800 bg-slate-900/30 hover:border-slate-700')}><div className="flex items-center gap-2"><span className="font-mono text-xs text-slate-200">{deployment.name}</span><StatusChip status={deployment.status === 'ready' ? 'ready' : deployment.status === 'failed' ? 'failed' : 'pending'} label={deployment.status} size="xs" /></div><p className="text-[10px] text-slate-500 mt-1">{deployment.candidateName}</p></button>)}</div>{activeDeployment && <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 space-y-3"><div className="flex flex-wrap items-center gap-2"><StatusChip status={activeDeployment.status === 'ready' ? 'ready' : activeDeployment.status === 'failed' ? 'failed' : 'pending'} label={activeDeployment.status} size="sm" /><span className="font-mono text-sm text-slate-200">{activeDeployment.name}</span><span className="text-xs text-slate-500">{activeDeployment.candidateName}</span><span className="ml-auto text-[10px] text-slate-600">{new Date(activeDeployment.createdAt).toLocaleString()}</span></div><div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs"><div><span className="block text-slate-600">Cluster</span><span className="text-slate-300">{activeDeployment.cluster}</span></div><div><span className="block text-slate-600">Machine</span><span className="text-slate-300">{MOCK_MACHINE_TYPES.find((machine) => machine.id === activeDeployment.machineType)?.label || activeDeployment.machineType}</span></div><div><span className="block text-slate-600">Accelerator</span><span className="text-slate-300">{activeDeployment.accelerator}</span></div><div><span className="block text-slate-600">Allocation</span><span className="text-slate-300">{activeDeployment.nodes} × {activeDeployment.gpusPerNode} cards</span></div></div><p className="font-mono text-xs text-slate-500 break-all">{activeDeployment.endpoint || 'Gateway endpoint not available yet'}</p><div className="flex flex-wrap gap-1">{(activeDeployment.pods || []).map((pod) => <Badge key={pod.name} tone={pod.ready ? 'success' : 'warning'} size="xs">{pod.name} · {pod.status}{pod.reason ? ` · ${pod.reason}` : ''}</Badge>)}</div>{activeDeployment.error && <p className="text-xs text-red-300">{activeDeployment.error}</p>}</div>}</> : <p className="text-xs text-slate-600">No deployments yet.</p>}</div>
                </>
            );

        case 'benchmark':
            return (
                <>
                    <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 px-4 py-3 mb-4">
                        <div className="flex items-center gap-2 text-sm font-semibold text-blue-200"><FlaskConical className="w-4 h-4" /> Independent Benchmark tool</div>
                        <p className="text-xs text-slate-400 mt-1">Benchmark measures a deployed service and produces the data required by Performance & TCO. It does not depend on Simulation.</p>
                    </div>
                    <div className="mb-4"><Label>Deployed service</Label><Select value={activeDeploymentId} onChange={(e) => setActiveDeploymentId(e.target.value)}><option value="">Select a ready service…</option>{deployments.map((deployment) => <option key={deployment.id} value={deployment.id}>{deployment.name} · {deployment.cluster} · {deployment.status}</option>)}</Select></div>
                    <div className="flex justify-end mb-5">
                        <Button disabled={!activeDeploymentId || running('benchmark')} isLoading={running('benchmark')} onClick={handleBenchmark}><FlaskConical className="w-3.5 h-3.5" /> Run benchmark</Button>
                    </div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Benchmark runs</h4>
                    <div className="space-y-2">{benchmarkRuns.map((run) => <div key={run.id} className="rounded-lg border border-slate-800 p-3 text-xs"><div className="flex justify-between"><span className="font-mono text-slate-200">{run.name}</span><span className="text-slate-600">{new Date(run.createdAt).toLocaleTimeString()}</span></div><div className="flex gap-3 mt-2 text-slate-400"><span>{run.measured.throughputTps} tok/s</span><span>TTFT {run.measured.ttftMs}ms</span><span>TPOT {run.measured.tpotMs}ms</span></div></div>)}{!benchmarkRuns.length && <p className="text-xs text-slate-600">No benchmark runs yet.</p>}</div>
                </>
            );

        case 'simulation':
            return (
                <>
                    <div className="rounded-lg border border-violet-500/20 bg-violet-500/5 px-4 py-3 mb-4">
                        <div className="flex items-center gap-2 text-sm font-semibold text-violet-200"><Repeat className="w-4 h-4" /> Independent Simulation tool</div>
                        <p className="text-xs text-slate-400 mt-1">Simulation projects behavior for a deployed service. It can run without Benchmark and is not a prerequisite for Performance & TCO.</p>
                    </div>
                    <div className="mb-4"><Label>Deployed service</Label><Select value={activeDeploymentId} onChange={(e) => setActiveDeploymentId(e.target.value)}><option value="">Select a ready service…</option>{deployments.map((deployment) => <option key={deployment.id} value={deployment.id}>{deployment.name} · {deployment.cluster} · {deployment.status}</option>)}</Select></div>
                    <div className="flex justify-end mb-5">
                        <Button variant="secondary" disabled={!activeDeploymentId || running('simulation')} isLoading={running('simulation')} onClick={handleSimulation}><Repeat className="w-3.5 h-3.5" /> Run simulation</Button>
                    </div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-2">Simulation runs</h4>
                    <div className="space-y-2">{simulationRuns.map((run) => <div key={run.id} className="rounded-lg border border-slate-800 p-3 text-xs"><div className="flex justify-between"><span className="font-mono text-slate-200">{run.deploymentName}</span><span className="text-slate-600">{new Date(run.createdAt).toLocaleTimeString()}</span></div><p className="text-slate-500 mt-1">{run.scenario}</p><div className="flex gap-3 mt-2 text-violet-300"><span>{run.projectedThroughputTps} tok/s projected</span><span>saturation @ {run.saturationConcurrency}</span></div></div>)}{!simulationRuns.length && <p className="text-xs text-slate-600">No simulation runs yet.</p>}</div>
                </>
            );

        case 'performance-tco':
            return (
                <>
                    <p className="text-sm text-slate-400 mb-4">Select one or more benchmark runs to compare measured benchmark data, performance, and TCO. Simulation data is intentionally not required.</p>
                    <div className="space-y-2 mb-4">{benchmarkRuns.map((run) => <label key={run.id} className={cn('flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2 cursor-pointer', selectedBenchmarkIds.includes(run.id) ? 'border-emerald-500/30 bg-emerald-500/5' : 'border-slate-800')}><input type="checkbox" className="accent-emerald-500" checked={selectedBenchmarkIds.includes(run.id)} onChange={() => toggle(selectedBenchmarkIds, run.id, setSelectedBenchmarkIds)} /><span className="font-mono text-xs text-slate-200">{run.name}</span><span className="text-xs text-slate-500">{run.deploymentName}</span><span className="ml-auto text-xs text-slate-400">{run.measured.throughputTps} tok/s · {run.totalGpus} GPU</span></label>)}</div>
                    {!benchmarkRuns.length && <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-4 mb-4 text-xs text-amber-300">Performance analysis requires benchmark data. Run a benchmark in the previous step first.</div>}
                    <div className="flex justify-end mb-5"><Button disabled={!selectedBenchmarkIds.length || running('performance-tco')} isLoading={running('performance-tco')} onClick={handleAnalyze}><DollarSign className="w-3.5 h-3.5" /> Analyze performance & TCO</Button></div>
                    {tco && <><div className="rounded-xl border border-slate-800 bg-slate-950/40 p-4 mb-4"><div className="flex items-center justify-between mb-3"><h3 className="text-sm font-semibold text-slate-200">Performance / TCO Pareto</h3><Badge tone="success" size="xs">lower cost · higher throughput</Badge></div><div className="relative h-48 border-l border-b border-slate-700 ml-8 mb-6"><span className="absolute -left-9 top-1/2 -rotate-90 text-[10px] text-slate-600">Throughput</span><span className="absolute left-1/2 -bottom-5 text-[10px] text-slate-600">Cost / 1M tokens →</span>{tco.map((row, index) => { const costs = tco.map((item) => item.costPerMillionTokens); const throughputs = tco.map((item) => item.throughputTps); const x = costs.length === 1 ? 50 : 10 + ((row.costPerMillionTokens - Math.min(...costs)) / (Math.max(...costs) - Math.min(...costs) || 1)) * 80; const y = throughputs.length === 1 ? 50 : 10 + ((row.throughputTps - Math.min(...throughputs)) / (Math.max(...throughputs) - Math.min(...throughputs) || 1)) * 80; const pareto = !tco.some((other) => other.costPerMillionTokens <= row.costPerMillionTokens && other.throughputTps >= row.throughputTps && other.candidateId !== row.candidateId); return <div key={row.benchmarkId} title={`${row.name}: $${row.costPerMillionTokens}/1M, ${row.throughputTps} tok/s`} className={cn('absolute -translate-x-1/2 translate-y-1/2 w-4 h-4 rounded-full border-2', pareto ? 'bg-emerald-400 border-emerald-200 shadow-[0_0_12px_rgba(52,211,153,.7)]' : 'bg-slate-500 border-slate-300')} style={{ left: `${x}%`, bottom: `${y}%` }}><span className="absolute left-5 -top-1 text-[10px] text-slate-400 whitespace-nowrap">{index + 1}</span></div>; })}</div></div><div className="overflow-x-auto mb-4"><table className="w-full text-xs"><thead><tr className="text-left text-slate-500 border-b border-slate-800"><th className="py-2">Config</th><th>Benchmark</th><th>TTFT</th><th>TPOT</th><th>Throughput</th><th>$/month</th><th>$/1M tok</th></tr></thead><tbody>{tco.map((row) => <tr key={row.benchmarkId} className="border-b border-slate-900 font-mono text-slate-300"><td className="py-2">{row.name}</td><td>{row.benchmarkId.slice(-8)}</td><td>{row.ttftMs}ms</td><td>{row.tpotMs}ms</td><td>{row.throughputTps}</td><td>${row.monthlyCost.toLocaleString()}</td><td className="text-emerald-400">${row.costPerMillionTokens}</td></tr>)}</tbody></table></div></>}
                    {rec && <div className="rounded-xl border border-violet-500/30 bg-violet-500/5 p-4"><div className="flex items-center gap-2 mb-2"><Sparkles className="w-4 h-4 text-violet-400" /><span className="text-sm font-semibold text-violet-200">Agent recommendation</span><StatusChip status={rec.slaMet ? 'approved' : 'warnings'} label={rec.slaMet ? 'Meets SLA' : 'SLA at risk'} size="xs" /></div><p className="text-xs text-slate-400 leading-relaxed">{rec.explanation}</p></div>}
                </>
            );

        default:
            return null;
    }
}

// ---------------------------------------------------------------------------
// A single stage page (one tab). The left app nav is the pipeline; this page
// renders one stage plus "previous / next" guidance to walk the flow.
// ---------------------------------------------------------------------------
export default function OptimizationStage({ stageView, onNavigateBack, onNavigate, onToggleMobileNav }) {
    const ctx = useWorkflow();
    const stage = stageByView(stageView) || STAGES[0];
    const idx = STAGES.findIndex((s) => s.id === stage.id);
    const prev = stage.id === 'benchmark' || stage.id === 'simulation'
        ? stageByView('opt-deploy')
        : stage.id === 'performance-tco'
            ? stageByView('opt-benchmark')
            : STAGES[idx - 1];
    const next = stage.id === 'benchmark'
        ? stageByView('opt-performance')
        : stage.id === 'simulation'
            ? null
            : STAGES[idx + 1];
    const status = ctx.st(stage.id);

    return (
        <div className="min-h-screen pt-16">
            <WellLitHeader
                pageTitle={stage.label}
                badgeLabel="Deploy workflow"
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                isPrototype
            />

            <div className={cn('py-8 space-y-5', stage.id === 'simulation' ? 'w-full' : 'max-w-4xl mx-auto px-4 sm:px-6')}>
                {/* Context strip: position in the pipeline + progress + mock tag */}
                <div className={cn(
                    'flex flex-wrap items-center justify-between gap-3',
                    stage.id === 'simulation' && 'mx-4 sm:mx-6 lg:ml-28 lg:mr-8',
                )}>
                    <div className="flex items-center gap-2 text-xs text-slate-400">
                        <button onClick={() => onNavigate?.('optimization-workspace')} className="hover:text-slate-200 cursor-pointer">Deploy workflow</button>
                        <ChevronRight className="w-3 h-3 text-slate-600" />
                        <span className="font-mono">{stage.id === 'simulation' ? 'Simulation' : stage.parallel ? 'Independent tool' : `Step ${stage.step}`}</span>
                        <span className="text-slate-600">·</span>
                        <span>{stage.group}</span>
                        {stage.parallel && stage.id !== 'simulation' && <Badge tone="violet" size="xs" className="font-mono">parallel branch</Badge>}
                        {stage.agent && <Badge tone="info" size="xs" className="font-mono ml-1">agent?</Badge>}
                        <MockChip stepId={stage.id} />
                    </div>
                    <div className="flex items-center gap-3">
                        <div className="w-32 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                            <div className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all" style={{ width: `${ctx.progressPct}%` }} />
                        </div>
                        <span className="text-[11px] font-mono text-slate-500">{ctx.progressPct}%</span>
                    </div>
                </div>

                {/* Stage content */}
                {stage.id === 'simulation' ? (
                    <SimulationDashboard embedded />
                ) : <Panel padding="none" className="overflow-hidden">
                    <div className="flex items-center justify-between gap-4 px-5 py-3.5 border-b border-theme-border">
                        <h2 className="text-base font-bold text-theme-text truncate">{stage.label}</h2>
                        <StatusText status={status} />
                    </div>
                    <div className="p-5">
                        <StageBody stageId={stage.id} ctx={ctx} />
                    </div>
                </Panel>}

                {/* Guidance: previous / next */}
                <div className={cn(
                    'rounded-2xl border bg-slate-900/40 px-4 py-3 flex flex-wrap items-center justify-between gap-3',
                    stage.parallel ? 'border-violet-500/20' : 'border-slate-800',
                    stage.id === 'simulation' && 'mx-4 sm:mx-6 lg:ml-28 lg:mr-8',
                )}>
                    {prev ? (
                        <Button variant="secondary" onClick={() => onNavigate?.(prev.view)}>
                            <ArrowLeft className="w-3.5 h-3.5" /> {prev.label}
                        </Button>
                    ) : <span />}
                    <span className="text-xs text-slate-500">
                        {stage.id === 'deployment' ? 'Choose either independent evaluation branch'
                            : stage.id === 'benchmark' ? 'Independent branch · output can feed Performance & TCO'
                                : stage.id === 'simulation' ? 'No required next step'
                                    : next ? 'Next step in the flow' : 'Final step'}
                    </span>
                    {stage.id === 'deployment' ? (
                        <div className="flex gap-2">
                            <Button onClick={() => onNavigate?.('opt-benchmark')}><FlaskConical className="w-3.5 h-3.5" /> Benchmark</Button>
                            <Button variant="secondary" onClick={() => onNavigate?.('opt-simulation')}><Repeat className="w-3.5 h-3.5" /> Simulation</Button>
                        </div>
                    ) : stage.id === 'simulation' ? (
                        <Button onClick={() => onNavigate?.('optimization-workspace')}>Back to workflow map <ChevronRight className="w-3.5 h-3.5" /></Button>
                    ) : next ? (
                        <Button onClick={() => onNavigate?.(next.view)}>
                            {stage.parallel ? 'Analyze benchmark: ' : 'Continue: '}{next.label} <ArrowRight className="w-3.5 h-3.5" />
                        </Button>
                    ) : (
                        <Button onClick={() => onNavigate?.('results-store')}>
                            Finish · View in Results Store <ChevronRight className="w-3.5 h-3.5" />
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}

// ---------------------------------------------------------------------------
// Overview / landing: a map of the whole pipeline as cards (no left rail — the
// app navigation already lists the stages). Lets the user start or resume.
// ---------------------------------------------------------------------------
export function OptimizationOverview({ onNavigateBack, onNavigate, onToggleMobileNav }) {
    const ctx = useWorkflow();
    const firstIncomplete = STAGES.find((s) => ctx.st(s.id) !== 'done') || STAGES[0];

    return (
        <div className="min-h-screen pt-16">
            <WellLitHeader
                pageTitle="Deploy Workflow"
                badgeLabel="Optimization"
                onNavigateBack={onNavigateBack}
                onToggleMobileNav={onToggleMobileNav}
                isPrototype
            />
            <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
                <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 px-5 py-4 flex items-start gap-3">
                    <div className="text-sm text-slate-300 space-y-1">
                        <p className="font-semibold text-amber-300">Prototype — backend is mocked</p>
                        <p className="text-slate-400">
                            Define → source candidates → deploy → Benchmark / Simulation → analyze Benchmark data. Each function has its own tab.
                            Missing backends are stubbed in <code className="text-slate-300 font-mono text-xs">mockBackend.js</code>;
                            hover a stage tag to see the real backend it stands in for.
                        </p>
                    </div>
                </div>

                <div className="flex items-center gap-3">
                    <div className="flex-1 h-2 rounded-full bg-slate-800 overflow-hidden border border-slate-900">
                        <div className="h-full bg-gradient-to-r from-emerald-500 to-teal-400 transition-all duration-500" style={{ width: `${ctx.progressPct}%` }} />
                    </div>
                    <span className="text-xs font-mono text-slate-400 shrink-0">{ctx.progressPct}%</span>
                    <Button onClick={() => onNavigate?.(firstIncomplete.view)}>
                        {ctx.progressPct === 0 ? 'Start' : ctx.progressPct === 100 ? 'Review' : 'Resume'} <ArrowRight className="w-3.5 h-3.5" />
                    </Button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {STAGES.map((s) => {
                        const Icon = STAGE_ICON[s.id] || Circle;
                        const status = ctx.st(s.id);
                        return (
                            <button
                                key={s.id}
                                onClick={() => onNavigate?.(s.view)}
                                className="text-left rounded-2xl border border-slate-800 bg-slate-900/40 hover:border-slate-600 p-4 flex items-start gap-3 transition-colors cursor-pointer"
                            >
                                <div className={cn('w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border',
                                    status === 'done' ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-400'
                                        : status === 'running' ? 'bg-slate-800 border-blue-500/50 text-blue-300'
                                            : 'bg-slate-900 border-slate-700 text-slate-400')}>
                                    {status === 'done' ? <CheckCircle2 className="w-4.5 h-4.5" />
                                        : status === 'running' ? <Loader2 className="w-4 h-4 animate-spin" />
                                            : <Icon className="w-4.5 h-4.5" />}
                                </div>
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2">
                                        <span className="text-[11px] font-mono text-slate-500">{s.parallel ? 'Independent tool' : `Step ${s.step}`}</span>
                                        {s.parallel && s.id !== 'simulation' && <Badge tone="violet" size="xs" className="font-mono">parallel</Badge>}
                                        {s.agent && <Badge tone="info" size="xs" className="font-mono">agent?</Badge>}
                                        <MockChip stepId={s.id} />
                                    </div>
                                    <h3 className="text-sm font-semibold text-theme-text truncate">{s.label}</h3>
                                    <span className="text-[10px] uppercase tracking-wider text-slate-600 font-bold">{s.group}</span>
                                </div>
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
