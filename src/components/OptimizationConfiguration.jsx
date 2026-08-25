// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
//
// Configuration resource page (GPUStack-style). Produce a deployable
// configuration from an llm-d guide template (primary) or an AIC prediction
// (optional recommendation), then hand the parameters to Evaluate.
//
// Handoff strategy: parameter handoff ("方案 1"). The rendered YAML is a
// read-only preview; Evaluate deploys from the structured parameters and the
// deploy provider re-renders the guide template at deploy time.

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, Cpu, FileCode, Loader2, Send, WandSparkles } from 'lucide-react';
import { loadGuideCatalog, planGuideDeployment } from './OptimizationWorkspace/guidePlanningBackend';
import { checkOptimalBenchSupport, searchOptimalBenchCandidates } from './OptimizationWorkspace/candidateBackend';

const PREFILL_KEY = 'prism_evaluate_prefill_workloads';

const inputClass =
    'mt-1 h-9 w-full border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100 outline-none focus:border-cyan-500';
const labelClass = 'text-[11px] font-medium uppercase tracking-wide text-slate-400';

const defaultBenchmark = () => ({
    harness: 'inference-perf',
    workload: 'sanity_random.yaml',
    parallelism: 1,
    wait_timeout_seconds: 7200,
});

function slug(value) {
    return String(value || 'workload')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 40) || 'workload';
}

function sendWorkloadsToEvaluate(workloads, onNavigate) {
    sessionStorage.setItem(PREFILL_KEY, JSON.stringify(workloads));
    onNavigate('optimization-evaluate');
}

export default function OptimizationConfiguration({ onNavigate }) {
    const [sourceMode, setSourceMode] = useState('guide');

    // Shared model context.
    const [model, setModel] = useState('Qwen/Qwen3-0.6B');

    // Guide-based state.
    const [catalog, setCatalog] = useState(null);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState('');
    const [selection, setSelection] = useState({ guide: '', accelerator: '', modelServer: '' });
    const [replicas, setReplicas] = useState(1);
    const [tensorParallelSize, setTensorParallelSize] = useState(1);
    const [planning, setPlanning] = useState(false);
    const [planResult, setPlanResult] = useState(null);
    const [planError, setPlanError] = useState('');

    // AIC state.
    const [aicSystem, setAicSystem] = useState('b60');
    const [aicBackend, setAicBackend] = useState('vllm');
    const [aicGpus, setAicGpus] = useState(8);
    const [aicLoading, setAicLoading] = useState(false);
    const [aicError, setAicError] = useState('');
    const [aicCandidates, setAicCandidates] = useState(null);

    useEffect(() => {
        let active = true;
        setCatalogLoading(true);
        loadGuideCatalog()
            .then((payload) => {
                if (!active) return;
                setCatalog(payload);
                const guide = payload.guides?.[0];
                const accelerator = guide?.accelerators?.[0];
                const modelServer = accelerator?.modelServers?.[0];
                setSelection({
                    guide: guide?.id || '',
                    accelerator: accelerator?.id || '',
                    modelServer: modelServer?.id || '',
                });
            })
            .catch((error) => active && setCatalogError(error.message || 'Could not load guide catalog'))
            .finally(() => active && setCatalogLoading(false));
        return () => { active = false; };
    }, []);

    const guides = catalog?.guides || [];
    const selectedGuide = guides.find((item) => item.id === selection.guide);
    const accelerators = selectedGuide?.accelerators || [];
    const selectedAccelerator = accelerators.find((item) => item.id === selection.accelerator);
    const modelServers = selectedAccelerator?.modelServers || [];

    const selectGuide = (guide) => {
        const next = guides.find((item) => item.id === guide);
        const accelerator = next?.accelerators?.[0];
        setSelection({
            guide,
            accelerator: accelerator?.id || '',
            modelServer: accelerator?.modelServers?.[0]?.id || '',
        });
    };
    const selectAccelerator = (accelerator) => {
        const next = accelerators.find((item) => item.id === accelerator);
        setSelection((current) => ({ ...current, accelerator, modelServer: next?.modelServers?.[0]?.id || '' }));
    };

    const canGenerate = useMemo(
        () => Boolean(selection.guide && selection.accelerator && selection.modelServer && model.trim())
            && Number.isInteger(Number(replicas)) && Number(replicas) >= 1
            && Number.isInteger(Number(tensorParallelSize)) && Number(tensorParallelSize) >= 1,
        [selection, model, replicas, tensorParallelSize],
    );

    const generate = async () => {
        setPlanning(true);
        setPlanError('');
        setPlanResult(null);
        try {
            const result = await planGuideDeployment({
                ...selection,
                model: model.trim(),
                replicas: Number(replicas),
                tensorParallelSize: Number(tensorParallelSize),
                environment: { mode: 'current', kubernetesMode: 'disabled' },
            });
            setPlanResult(result);
        } catch (error) {
            setPlanError(error.message || 'Guide planning failed');
        } finally {
            setPlanning(false);
        }
    };

    const sendGuideToEvaluate = () => {
        const isPd = selection.guide === 'pd-disaggregation';
        const reps = Number(replicas);
        const tp = Number(tensorParallelSize);
        const workload = {
            id: `${slug(selection.guide)}-${Date.now().toString(36)}`,
            guide: selection.guide,
            guide_variant: isPd ? 'vllm' : '',
            model: model.trim(),
            mount_path: '',
            replicas: reps,
            tensor_parallel_size: tp,
            prefill_replicas: isPd ? reps : null,
            prefill_tensor_parallel_size: isPd ? tp : null,
            decode_replicas: isPd ? reps : null,
            decode_tensor_parallel_size: isPd ? tp : null,
            include_baseline: true,
            custom_parameters: [],
            benchmark: defaultBenchmark(),
        };
        sendWorkloadsToEvaluate([workload], onNavigate);
    };

    const runAic = async () => {
        setAicLoading(true);
        setAicError('');
        setAicCandidates(null);
        const workload = { model: model.trim() };
        const searchConfig = {
            aicSystemName: aicSystem.trim(),
            aicBackendName: aicBackend,
            aicDatabaseMode: 'SILICON',
            totalGpus: Number(aicGpus),
        };
        try {
            await checkOptimalBenchSupport(workload, searchConfig);
            const candidates = await searchOptimalBenchCandidates(workload, ['aic'], searchConfig, null);
            setAicCandidates(candidates);
        } catch (error) {
            setAicError(error.message || 'AIC prediction failed');
        } finally {
            setAicLoading(false);
        }
    };

    const sendCandidateToEvaluate = (candidate) => {
        const decodeReplicas = candidate.decodeReplicas || candidate.replicas || 1;
        const decodeTp = candidate.decodeTp || candidate.tensorParallelSize || 1;
        const isPd = Boolean(candidate.prefillTp || candidate.prefillReplicas);
        const workload = {
            id: `${slug(candidate.name || candidate.id)}-${Date.now().toString(36)}`,
            guide: isPd ? 'pd-disaggregation' : 'optimized-baseline',
            guide_variant: isPd ? (['vllm', 'vllm-rdma'].includes(candidate.topologyMode) ? candidate.topologyMode : 'vllm') : '',
            model: model.trim(),
            mount_path: '',
            replicas: decodeReplicas,
            tensor_parallel_size: decodeTp,
            prefill_replicas: isPd ? (candidate.prefillReplicas || 1) : null,
            prefill_tensor_parallel_size: isPd ? (candidate.prefillTp || 1) : null,
            decode_replicas: isPd ? decodeReplicas : null,
            decode_tensor_parallel_size: isPd ? decodeTp : null,
            include_baseline: false,
            custom_parameters: [],
            benchmark: defaultBenchmark(),
        };
        sendWorkloadsToEvaluate([workload], onNavigate);
    };

    const summary = planResult?.summary || {};
    const validation = planResult?.validation || {};

    return (
        <section className="mx-auto flex max-w-[1500px] flex-col gap-5 px-5 py-7 text-slate-100">
            <header className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
                <div>
                    <p className="text-xs font-semibold uppercase text-emerald-400">Optimization</p>
                    <h1 className="mt-1 text-2xl font-semibold">Configuration</h1>
                    <p className="mt-2 text-sm text-slate-400">
                        Build a deployable configuration from an llm-d guide template, or let AIC predict a topology,
                        then send the parameters to Evaluate.
                    </p>
                </div>
            </header>

            <div className="flex flex-wrap gap-2">
                {[
                    ['guide', 'Guide template'],
                    ['aic', 'AIC prediction'],
                ].map(([mode, label]) => (
                    <button
                        key={mode}
                        type="button"
                        onClick={() => setSourceMode(mode)}
                        className={`h-9 border px-3 text-xs ${sourceMode === mode ? 'border-cyan-500 bg-cyan-500/10 text-cyan-200' : 'border-slate-700 text-slate-400 hover:border-slate-600'}`}
                    >
                        {label}
                    </button>
                ))}
            </div>

            <div className="grid gap-3 border border-slate-800 bg-slate-950/40 p-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                    <span className={labelClass}>Model</span>
                    <input className={inputClass} value={model} placeholder="Organization/model-name"
                        onChange={(event) => setModel(event.target.value)} />
                </div>
            </div>

            {sourceMode === 'guide' && (
                <div className="space-y-4">
                    <section className="border border-slate-800 bg-slate-950/40 p-4">
                        <h2 className="mb-3 text-sm font-semibold">Guide template</h2>
                        {catalogError && (
                            <div className="mb-3 flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-200">
                                <AlertTriangle className="h-4 w-4" /> {catalogError}
                            </div>
                        )}
                        {catalogLoading ? (
                            <div className="flex items-center gap-2 text-xs text-slate-400">
                                <Loader2 className="h-4 w-4 animate-spin" /> Loading guide catalog…
                            </div>
                        ) : (
                            <div className="grid gap-3 md:grid-cols-3">
                                <div>
                                    <span className={labelClass}>Guide</span>
                                    <select className={inputClass} value={selection.guide} onChange={(event) => selectGuide(event.target.value)}>
                                        {guides.map((guide) => <option key={guide.id} value={guide.id}>{guide.label || guide.id}</option>)}
                                    </select>
                                </div>
                                <div>
                                    <span className={labelClass}>Accelerator</span>
                                    <select className={inputClass} value={selection.accelerator} onChange={(event) => selectAccelerator(event.target.value)}>
                                        {accelerators.map((accelerator) => <option key={accelerator.id} value={accelerator.id}>{accelerator.id}</option>)}
                                    </select>
                                </div>
                                <div>
                                    <span className={labelClass}>Model server</span>
                                    <select className={inputClass} value={selection.modelServer} onChange={(event) => setSelection((current) => ({ ...current, modelServer: event.target.value }))}>
                                        {modelServers.map((server) => <option key={server.id} value={server.id}>{server.id}</option>)}
                                    </select>
                                </div>
                            </div>
                        )}
                        <div className="mt-3 grid gap-3 md:grid-cols-2">
                            <div>
                                <span className={labelClass}>Replicas</span>
                                <input type="number" min="1" className={inputClass} value={replicas} onChange={(event) => setReplicas(event.target.value)} />
                            </div>
                            <div>
                                <span className={labelClass}>Tensor parallel size</span>
                                <input type="number" min="1" className={inputClass} value={tensorParallelSize} onChange={(event) => setTensorParallelSize(event.target.value)} />
                            </div>
                        </div>
                        {catalog && (
                            <p className="mt-3 text-[10px] text-slate-500">
                                Source: {catalog.repository || 'llm-d/llm-d'}@{catalog.ref || 'main'} / guides / {selection.guide} / {selection.accelerator} / {selection.modelServer}
                            </p>
                        )}
                        <div className="mt-4 flex justify-end">
                            <button type="button" disabled={!canGenerate || planning}
                                onClick={generate}
                                className="inline-flex h-9 items-center gap-2 border border-cyan-500 bg-cyan-500/10 px-3 text-xs text-cyan-200 disabled:opacity-40">
                                {planning ? <Loader2 className="h-4 w-4 animate-spin" /> : <WandSparkles className="h-4 w-4" />}
                                Generate
                            </button>
                        </div>
                    </section>

                    {planError && (
                        <div className="flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                            <AlertTriangle className="h-4 w-4" /> {planError}
                        </div>
                    )}

                    {planResult && (
                        <section className="border border-slate-800 bg-slate-950/40 p-4">
                            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <h2 className="text-sm font-semibold">Generated deployable configuration</h2>
                                <span className={`border px-2 py-0.5 text-[10px] ${validation.status === 'invalid' ? 'border-red-500/40 text-red-300' : validation.status === 'warnings' ? 'border-amber-500/40 text-amber-300' : 'border-emerald-500/40 text-emerald-300'}`}>
                                    {planResult.status || validation.status || 'planned'}
                                </span>
                            </div>
                            <div className="mb-3 grid grid-cols-2 gap-2 text-xs md:grid-cols-4">
                                <div><span className="block text-slate-600">Machine</span><span className="text-slate-300"><Cpu className="mr-1 inline h-3 w-3" />{planResult.machineProfile?.cpu?.logicalCores ?? '—'} CPU · {planResult.machineProfile?.memoryGiB ?? '—'} GiB</span></div>
                                <div><span className="block text-slate-600">Accelerator</span><span className="text-slate-300">{planResult.machineProfile?.accelerator?.count ?? 0} × {planResult.machineProfile?.accelerator?.model || 'not detected'}</span></div>
                                <div><span className="block text-slate-600">Replicas</span><span className="text-slate-300">{summary.guideReplicas ?? '—'} → {summary.plannedReplicas ?? '—'}</span></div>
                                <div><span className="block text-slate-600">Tensor parallel</span><span className="text-slate-300">TP {summary.tensorParallelSize ?? tensorParallelSize}</span></div>
                            </div>
                            {(validation.errors || []).map((error) => <p key={error} className="mb-1 text-xs text-red-300">Error: {error}</p>)}
                            {(validation.warnings || []).map((warning) => <p key={warning} className="mb-1 text-xs text-amber-300">Warning: {warning}</p>)}
                            <div className="mt-3">
                                <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-400">
                                    <FileCode className="h-3.5 w-3.5" /> Rendered YAML (preview — Evaluate deploys from the parameters above)
                                </div>
                                <textarea readOnly value={planResult.plannedDeployment?.content || ''} rows={18} spellCheck={false}
                                    className="w-full resize-y border border-slate-800 bg-slate-950 p-3 font-mono text-[10px] leading-relaxed text-slate-300 outline-none" />
                            </div>
                            <div className="mt-4 flex justify-end">
                                <button type="button" disabled={validation.status === 'invalid'} onClick={sendGuideToEvaluate}
                                    className="inline-flex h-9 items-center gap-2 border border-emerald-500 bg-emerald-500/10 px-3 text-xs text-emerald-200 disabled:opacity-40">
                                    <Send className="h-4 w-4" /> Send to Evaluate
                                </button>
                            </div>
                        </section>
                    )}
                </div>
            )}

            {sourceMode === 'aic' && (
                <div className="space-y-4">
                    <section className="border border-slate-800 bg-slate-950/40 p-4">
                        <h2 className="mb-3 text-sm font-semibold">AIC prediction</h2>
                        <div className="grid gap-3 md:grid-cols-3">
                            <div>
                                <span className={labelClass}>Hardware profile</span>
                                <input className={inputClass} value={aicSystem} placeholder="b60 / h100_sxm" onChange={(event) => setAicSystem(event.target.value)} />
                            </div>
                            <div>
                                <span className={labelClass}>Serving backend</span>
                                <select className={inputClass} value={aicBackend} onChange={(event) => setAicBackend(event.target.value)}>
                                    <option value="vllm">vLLM</option>
                                    <option value="sglang">SGLang</option>
                                    <option value="trtllm">TRT-LLM</option>
                                </select>
                            </div>
                            <div>
                                <span className={labelClass}>Available accelerators</span>
                                <input type="number" min="1" max="64" className={inputClass} value={aicGpus} onChange={(event) => setAicGpus(event.target.value)} />
                            </div>
                        </div>
                        <div className="mt-4 flex justify-end">
                            <button type="button" disabled={aicLoading || !model.trim() || !aicSystem.trim()} onClick={runAic}
                                className="inline-flex h-9 items-center gap-2 border border-cyan-500 bg-cyan-500/10 px-3 text-xs text-cyan-200 disabled:opacity-40">
                                {aicLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <WandSparkles className="h-4 w-4" />}
                                Predict candidates
                            </button>
                        </div>
                    </section>

                    {aicError && (
                        <div className="flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                            <AlertTriangle className="h-4 w-4" /> {aicError}
                        </div>
                    )}

                    {aicCandidates && (
                        <section className="border border-slate-800 bg-slate-950/40 p-4">
                            <h2 className="mb-3 text-sm font-semibold">Predicted candidates</h2>
                            {aicCandidates.length === 0 && <p className="text-xs text-slate-500">No candidates returned.</p>}
                            <div className="space-y-2">
                                {aicCandidates.map((candidate) => {
                                    const deployable = candidate.deployable !== false;
                                    return (
                                        <div key={candidate.id} className="flex flex-wrap items-center gap-3 border border-slate-800 bg-slate-900/40 p-3 text-xs">
                                            <span className="font-mono text-slate-200">{candidate.name || candidate.id}</span>
                                            <span className="text-slate-500">{candidate.sourceLabel || candidate.source}</span>
                                            <span className="text-slate-400"><Cpu className="mr-1 inline h-3 w-3" />{candidate.totalGpus ?? '—'} GPU</span>
                                            {candidate.prefillTp > 0 && <span className="font-mono text-slate-500">P {candidate.prefillTp}×{candidate.prefillReplicas}</span>}
                                            <span className="font-mono text-slate-500">D {candidate.decodeTp || candidate.tensorParallelSize || 1}×{candidate.decodeReplicas || candidate.replicas || 1}</span>
                                            {candidate.predicted && <span className="text-slate-400">TTFT {candidate.predicted.ttftMs}ms · {candidate.predicted.throughputTps} tok/s</span>}
                                            {!deployable && <span className="text-red-300">{candidate.deploymentNote || 'not deployable'}</span>}
                                            <button type="button" disabled={!deployable} onClick={() => sendCandidateToEvaluate(candidate)}
                                                className="ml-auto inline-flex h-8 items-center gap-2 border border-emerald-500 bg-emerald-500/10 px-2 text-emerald-200 disabled:opacity-40">
                                                <Send className="h-3.5 w-3.5" /> Send to Evaluate
                                            </button>
                                        </div>
                                    );
                                })}
                            </div>
                        </section>
                    )}
                </div>
            )}

            <div className="flex items-center justify-between border border-slate-800 bg-slate-900/40 px-4 py-3 text-xs text-slate-500">
                <span>Configuration hands parameters to Evaluate; deployment and status live in Evaluate.</span>
                <button onClick={() => onNavigate('optimization-evaluate')} className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200">
                    Open Evaluate <ChevronRight className="h-3 w-3" />
                </button>
            </div>
        </section>
    );
}
