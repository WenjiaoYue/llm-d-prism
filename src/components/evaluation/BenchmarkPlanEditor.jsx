import {
    Activity, AlertTriangle, Check, ChevronDown, CircleGauge, Database,
    Gauge, Plus, Server, Settings2, ShieldCheck, Target, Trash2,
} from "lucide-react";
import { applyRecommendedWorkload, benchmarkWorkloadMode } from "../../features/evaluation/capabilities";
import { comparisonName } from "../../features/evaluation/domain";

const inputClass = "mt-1 h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs text-slate-100 outline-none transition focus:border-cyan-400";

function SectionHeader({ icon, eyebrow, title, description, aside }) {
    const HeaderIcon = icon;
    return <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 px-5 py-4">
        <div className="flex min-w-0 gap-3">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-cyan-300"><HeaderIcon className="h-4 w-4" /></span>
            <div><p className="text-[9px] font-bold uppercase tracking-[0.18em] text-slate-500">{eyebrow}</p><h3 className="mt-0.5 text-sm font-semibold text-slate-100">{title}</h3>{description && <p className="mt-1 max-w-3xl text-[11px] leading-5 text-slate-400">{description}</p>}</div>
        </div>
        {aside}
    </div>;
}

function Field({ label, hint, children }) {
    return <label className="block text-[11px] font-medium text-slate-300">{label}{children}{hint && <span className="mt-1 block text-[9px] font-normal text-slate-500">{hint}</span>}</label>;
}

function ReadonlyFact({ label, value, accent = false }) {
    return <div className="min-w-0"><dt className="text-[9px] uppercase tracking-wide text-slate-500">{label}</dt><dd className={`mt-1 truncate text-xs font-medium ${accent ? "text-emerald-300" : "text-slate-200"}`}>{value || "—"}</dd></div>;
}

function WorkloadSummary({ benchmark }) {
    if (benchmark?.shared_prefix) {
        const workload = benchmark.shared_prefix;
        const stages = workload.stages || [];
        const total = Number(workload.num_groups || 0) * Number(workload.num_prompts_per_group || 0);
        const prompt = Number(workload.system_prompt_len || 0) + Number(workload.question_len || 0);
        return <div className="grid gap-2 sm:grid-cols-3">
            <ReadonlyFact label="Synthetic requests" value={total.toLocaleString()} />
            <ReadonlyFact label="Prompt / output" value={`${prompt.toLocaleString()} / ${Number(workload.output_len || 0).toLocaleString()} tokens`} />
            <ReadonlyFact label="Load sweep" value={stages.length ? `${stages[0].rate} → ${stages.at(-1).rate} req/s` : "No stages"} />
        </div>;
    }
    if (benchmark?.matrix?.length) return <div className="grid gap-2 sm:grid-cols-3"><ReadonlyFact label="Geometry points" value={benchmark.matrix.length} /><ReadonlyFact label="Concurrency stages" value={benchmark.concurrency_stages?.length || 0} /><ReadonlyFact label="Source" value="Guide default" /></div>;
    return <div className="grid gap-2 sm:grid-cols-3"><ReadonlyFact label="Profile" value={benchmark?.workload || "Guide default"} /><ReadonlyFact label="Harness" value={benchmark?.harness || "inference-perf"} /><ReadonlyFact label="Source" value={benchmark?.workload_yaml ? "Custom YAML" : "Repository profile"} /></div>;
}

function SharedPrefixEditor({ benchmark, setBenchmark }) {
    const update = (key, value) => setBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, [key]: value } }));
    const fields = [
        ["num_groups", "Prefix groups"], ["num_prompts_per_group", "Requests / group"],
        ["system_prompt_len", "Shared prefix", "tokens"], ["question_len", "Unique question", "tokens"],
        ["output_len", "Output length", "tokens"], ["interval", "Poisson interval", "seconds"],
    ];
    const workload = benchmark.shared_prefix || {};
    const total = Number(workload.num_groups || 0) * Number(workload.num_prompts_per_group || 0);
    const prompt = Number(workload.system_prompt_len || 0) + Number(workload.question_len || 0);
    return <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{fields.map(([key, label, unit]) => <Field key={key} label={label} hint={unit}><input type="number" min="1" className={inputClass} value={workload[key] ?? 1} onChange={(event) => update(key, Number(event.target.value))} /></Field>)}</div>
        <div className="flex flex-wrap gap-x-6 gap-y-2 rounded-lg border border-cyan-500/15 bg-cyan-500/[0.04] px-3 py-2 text-[10px]"><span><strong className="text-cyan-200">{total.toLocaleString()}</strong> requests</span><span><strong className="text-cyan-200">{prompt.toLocaleString()}</strong> prompt tokens / request</span><span><strong className="text-cyan-200">{workload.num_prompts_per_group || 0}</strong> reuse opportunities / prefix</span></div>
        <label className="flex items-center gap-2 text-xs text-slate-400"><input type="checkbox" className="accent-cyan-400" checked={Boolean(workload.enable_multi_turn_chat)} onChange={(event) => update("enable_multi_turn_chat", event.target.checked)} />Multi-turn reuse</label>
    </div>;
}

function MatrixEditor({ benchmark, setBenchmark }) {
    const rows = benchmark.matrix || [];
    const stages = benchmark.concurrency_stages || [];
    return <div className="overflow-hidden rounded-lg border border-slate-800">
        <table className="w-full text-left text-[10px]"><thead className="bg-slate-950/80 text-slate-500"><tr><th className="px-3 py-2">ISL</th><th className="px-3 py-2">OSL</th><th className="px-3 py-2">Concurrency</th><th className="px-3 py-2">Requests</th><th className="w-10" /></tr></thead>
            <tbody className="divide-y divide-slate-800">{rows.map((row, index) => { const stage = stages[index] || stages[0] || { concurrency: 1, num_requests: 32 }; return <tr key={index}>
                <td className="p-2"><input aria-label={`Input tokens ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={row.isl} onChange={(event) => setBenchmark((current) => ({ ...current, matrix: current.matrix.map((item, itemIndex) => itemIndex === index ? { ...item, isl: Number(event.target.value) } : item) }))} /></td>
                <td className="p-2"><input aria-label={`Output tokens ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={row.osl} onChange={(event) => setBenchmark((current) => ({ ...current, matrix: current.matrix.map((item, itemIndex) => itemIndex === index ? { ...item, osl: Number(event.target.value) } : item) }))} /></td>
                <td className="p-2"><input aria-label={`Concurrency ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={stage.concurrency} onChange={(event) => setBenchmark((current) => ({ ...current, concurrency_stages: current.matrix.map((_, itemIndex) => ({ ...(current.concurrency_stages?.[itemIndex] || current.concurrency_stages?.[0] || { num_requests: 32 }), concurrency: itemIndex === index ? Number(event.target.value) : (current.concurrency_stages?.[itemIndex]?.concurrency || current.concurrency_stages?.[0]?.concurrency || 1) })) }))} /></td>
                <td className="p-2"><input aria-label={`Requests ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={stage.num_requests} onChange={(event) => setBenchmark((current) => ({ ...current, concurrency_stages: current.matrix.map((_, itemIndex) => ({ ...(current.concurrency_stages?.[itemIndex] || current.concurrency_stages?.[0] || { concurrency: 1 }), num_requests: itemIndex === index ? Number(event.target.value) : (current.concurrency_stages?.[itemIndex]?.num_requests || current.concurrency_stages?.[0]?.num_requests || 32) })) }))} /></td>
                <td><button type="button" aria-label={`Delete geometry ${index + 1}`} onClick={() => setBenchmark((current) => ({ ...current, matrix: current.matrix.filter((_, itemIndex) => itemIndex !== index), concurrency_stages: current.concurrency_stages.filter((_, itemIndex) => itemIndex !== index) }))} className="p-2 text-slate-500 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button></td>
            </tr>; })}</tbody>
        </table>
        <button type="button" onClick={() => setBenchmark((current) => ({ ...current, matrix: [...(current.matrix || []), { isl: 1024, osl: 128 }], concurrency_stages: [...(current.concurrency_stages || []), { concurrency: 1, num_requests: 32 }] }))} className="flex w-full items-center justify-center gap-1 border-t border-slate-800 py-2 text-[10px] text-cyan-300 hover:bg-cyan-500/5"><Plus className="h-3 w-3" />Add geometry</button>
    </div>;
}

function RateStages({ benchmark, setBenchmark }) {
    const stages = benchmark?.shared_prefix?.stages || [];
    const updateStages = (update) => setBenchmark((current) => {
        const active = current || benchmark || {};
        const sharedPrefix = active.shared_prefix || {};
        return {
            ...active,
            shared_prefix: { ...sharedPrefix, stages: update(sharedPrefix.stages || []) },
        };
    });
    return <div className="overflow-hidden rounded-lg border border-slate-800">
        <div className="grid grid-cols-[1fr_1fr_40px] bg-slate-950/80 px-3 py-2 text-[9px] uppercase tracking-wide text-slate-500"><span>Offered rate</span><span>Duration</span><span /></div>
        <div className="divide-y divide-slate-800">{stages.map((stage, index) => <div key={index} className="grid grid-cols-[1fr_1fr_40px] items-center gap-2 p-2"><div className="relative"><input aria-label={`Rate ${index + 1}`} type="number" min="0.1" step="0.1" className={`${inputClass} mt-0 pr-14`} value={stage.rate} onChange={(event) => updateStages((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, rate: Number(event.target.value) } : item))} /><span className="absolute right-3 top-3 text-[9px] text-slate-600">req/s</span></div><div className="relative"><input aria-label={`Duration ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0 pr-8`} value={stage.duration} onChange={(event) => updateStages((items) => items.map((item, itemIndex) => itemIndex === index ? { ...item, duration: Number(event.target.value) } : item))} /><span className="absolute right-3 top-3 text-[9px] text-slate-600">s</span></div><button type="button" aria-label={`Delete stage ${index + 1}`} onClick={() => updateStages((items) => items.filter((_, itemIndex) => itemIndex !== index))} className="p-2 text-slate-500 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button></div>)}</div>
        <button type="button" onClick={() => updateStages((items) => [...items, { rate: Number(items.at(-1)?.rate || 0) + 10, duration: 60 }])} className="flex w-full items-center justify-center gap-1 border-t border-slate-800 py-2 text-[10px] text-cyan-300 hover:bg-cyan-500/5"><Plus className="h-3 w-3" />Add load stage</button>
    </div>;
}

export default function BenchmarkPlanEditor({
    targetMode, onEditTargets, selectedArtifacts, targetOptions, onToggleTarget, baselines, availableBaselines, setSelectedBaselines, readyDeployments, targetId,
    customEndpoint, sharedModel, sharedRuntime, cluster, clusterHardware,
    recommendedTests, selectedTestIds, setSelectedTestIds, tests, recommendedBenchmark,
    customBenchmark, setCustomBenchmark,
    workloadMode, selectWorkloadMode, minimumSuccessRate, setMinimumSuccessRate, runCount, runMatrix = [],
}) {
    const safeRecommendedBenchmark = recommendedBenchmark || applyRecommendedWorkload({}, null);
    const selectedDeployment = readyDeployments.find((item) => item.execution_id === targetId);
    const displayBenchmark = customBenchmark || tests[0]?.benchmark || safeRecommendedBenchmark;
    const targetCount = tests.length ? runCount / tests.length : targetMode === "existing" ? 1 : selectedArtifacts.length + baselines.length;
    const maxContext = selectedArtifacts.map((artifact) => {
        const content = artifact.deployable_configuration?.content || {};
        const serving = content.decode || content.serving || {};
        return Number(serving.maxModelLen || serving.max_model_len || content.model?.maxModelLen || 0);
    }).filter(Boolean).sort((a, b) => a - b)[0];
    const requestedContext = displayBenchmark?.shared_prefix ? Number(displayBenchmark.shared_prefix.system_prompt_len || 0) + Number(displayBenchmark.shared_prefix.question_len || 0) + Number(displayBenchmark.shared_prefix.output_len || 0) : 0;
    const contextInvalid = Boolean(maxContext && requestedContext > maxContext);

    return <div className="space-y-4">
        <div><p className="text-[10px] font-bold uppercase tracking-[0.2em] text-cyan-400">Benchmark</p><h2 className="mt-1 text-xl font-bold">Benchmark settings</h2><p className="mt-1 text-xs text-slate-400">Review or edit the targets, request data, load, execution, and pass criteria.</p></div>

        <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25">
            <SectionHeader icon={Target} eyebrow="01 · Targets" title="Configurations to benchmark" aside={<span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[9px] font-bold uppercase tracking-wide text-emerald-300">{targetCount} selected</span>} />
            <div className="grid gap-4 p-5 lg:grid-cols-[1.5fr_1fr]">
                <div className="space-y-2">{targetMode === "existing" ? <div className="flex items-center gap-3 rounded-lg border border-slate-800 bg-slate-950/50 p-3"><Server className="h-4 w-4 text-cyan-300" /><div className="min-w-0"><p className="text-xs font-semibold">Existing deployment</p><p className="truncate text-[10px] text-slate-500">{selectedDeployment?.forwarded_endpoint || selectedDeployment?.endpoint || customEndpoint || "Resolved endpoint"}</p></div><span className="ml-auto text-[9px] text-emerald-300">SELECTED</span></div> : <><div className="rounded-lg border border-slate-800 p-3"><div className="mb-2 flex items-center justify-between"><p className="text-[9px] font-bold uppercase tracking-wide text-slate-500">Saved configurations</p><button type="button" onClick={onEditTargets} className="text-[9px] text-cyan-300">Create or edit</button></div><div className="space-y-2">{targetOptions.map((option) => <label key={option.id} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 ${option.selected ? "border-cyan-500/35 bg-cyan-500/[0.05]" : "border-slate-800"}`}><input type="checkbox" className="accent-cyan-400" checked={option.selected} onChange={() => onToggleTarget(option.id)} /><span className="min-w-0"><strong className="block truncate text-[10px] text-slate-200">{option.label}</strong><em className="text-[9px] font-normal not-italic text-slate-500">{option.detail}</em></span></label>)}</div></div><div className="rounded-lg border border-slate-800 p-3"><p className="mb-2 text-[9px] font-bold uppercase tracking-wide text-slate-500">Optional reference targets</p><div className="grid gap-2 sm:grid-cols-2">{availableBaselines.map((baseline) => { const selected = baselines.includes(baseline); return <label key={baseline} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 ${selected ? "border-violet-500/35 bg-violet-500/[0.06]" : "border-slate-800"}`}><input type="checkbox" className="accent-violet-400" checked={selected} onChange={() => setSelectedBaselines((current) => current.includes(baseline) ? current.filter((item) => item !== baseline) : [...current, baseline])} /><span><strong className="block text-[10px] text-slate-200">{comparisonName(baseline)}</strong><em className="text-[9px] font-normal not-italic text-slate-500">Optional comparison</em></span></label>; })}</div></div></>}</div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-4 rounded-lg border border-slate-800 bg-slate-950/35 p-4"><ReadonlyFact label="Model" value={sharedModel} /><ReadonlyFact label="Runtime" value={sharedRuntime} /><ReadonlyFact label="Cluster" value={cluster?.name || cluster?.id || "Resolved deployment"} /><ReadonlyFact label="Accelerators" value={clusterHardware?.gpuCount ? `${clusterHardware.gpuCount} × ${clusterHardware.gpuModel || "accelerator"}` : "From snapshot"} /><ReadonlyFact label="Max context" value={maxContext ? `${maxContext.toLocaleString()} tokens` : "From deployment"} /><ReadonlyFact label="Monitoring" value="Collect automatically" accent /></dl>
            </div>
        </section>

        <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25">
            <SectionHeader icon={Activity} eyebrow="02 · Benchmark cases" title="Workloads to run" aside={<span className="text-xs font-semibold text-cyan-200">{tests.length} selected</span>} />
            <div className="grid gap-2 p-5 md:grid-cols-2">{recommendedTests.map((test) => { const selected = selectedTestIds.includes(test.id); return <button key={test.id} type="button" onClick={() => setSelectedTestIds((current) => current.includes(test.id) ? current.filter((id) => id !== test.id) : [...current, test.id])} className={`flex items-start gap-3 rounded-lg border p-3 text-left transition ${selected ? "border-cyan-500/30 bg-cyan-500/[0.05]" : "border-slate-800 bg-slate-950/30 opacity-60"}`}><span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border ${selected ? "border-cyan-400 bg-cyan-400 text-slate-950" : "border-slate-600"}`}>{selected && <Check className="h-3.5 w-3.5" />}</span><span className="min-w-0 flex-1"><span className="flex items-center justify-between gap-2"><strong className="text-xs text-slate-100">{test.name}</strong><em className="text-[8px] font-bold uppercase not-italic tracking-wide text-slate-500">Benchmark case</em></span><span className="mt-1 block text-[10px] leading-4 text-slate-500">{test.description || "Benchmark workload preset."}</span></span></button>; })}</div>
        </section>

        <div className="grid gap-4 xl:grid-cols-[1.15fr_.85fr]">
            <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25">
                <SectionHeader icon={Database} eyebrow="03 · Workload" title="Request data" aside={<button type="button" onClick={() => { const next = structuredClone(safeRecommendedBenchmark); setCustomBenchmark(next); selectWorkloadMode(benchmarkWorkloadMode(next), next); }} className="text-[10px] text-cyan-300">Reset defaults</button>} />
                <div className="space-y-4 p-5">{customBenchmark ? <>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{[["profile", "Saved profile"], ["shared-prefix", "Shared prefix"], ["matrix", "Geometry matrix"], ["yaml", "Custom YAML"]].map(([key, label]) => <button key={key} type="button" onClick={() => selectWorkloadMode(key)} className={`rounded-lg border px-2 py-2 text-[10px] ${workloadMode === key ? "border-cyan-400 bg-cyan-500/10 text-cyan-200" : "border-slate-800 text-slate-500"}`}>{label}</button>)}</div>
                    {workloadMode === "profile" && <Field label="Repository workload profile"><input className={inputClass} value={customBenchmark?.workload || ""} onChange={(event) => setCustomBenchmark((current) => ({ ...current, workload: event.target.value }))} /></Field>}
                    {workloadMode === "shared-prefix" && <SharedPrefixEditor benchmark={customBenchmark} setBenchmark={setCustomBenchmark} />}
                    {workloadMode === "matrix" && <MatrixEditor benchmark={customBenchmark} setBenchmark={setCustomBenchmark} />}
                    {workloadMode === "yaml" && <Field label="Raw workload YAML" hint="Advanced escape hatch; load, api, and data mappings are required."><textarea value={customBenchmark?.workload_yaml || ""} onChange={(event) => setCustomBenchmark((current) => ({ ...current, workload_yaml: event.target.value }))} spellCheck={false} className="mt-2 h-52 w-full resize-y rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[10px] leading-5 text-slate-300 outline-none focus:border-cyan-500" /></Field>}
                    {contextInvalid && <div className="flex gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-[10px] text-rose-200"><AlertTriangle className="h-4 w-4 shrink-0" /><span><strong>Request exceeds the deployed context limit.</strong><br />Requested {requestedContext.toLocaleString()} tokens; smallest target limit is {maxContext.toLocaleString()}.</span></div>}
                </> : <WorkloadSummary benchmark={displayBenchmark} />}</div>
            </section>

            <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25">
                <SectionHeader icon={Gauge} eyebrow="04 · Load" title="Load stages" description="Offered request rate and duration for each measured stage." />
                <div className="space-y-4 p-5">{displayBenchmark?.shared_prefix ? <><div className="flex gap-2"><span className="rounded-full border border-cyan-500/25 bg-cyan-500/10 px-2 py-1 text-[9px] text-cyan-200">Open-loop rate</span><span className="rounded-full border border-slate-700 px-2 py-1 text-[9px] text-slate-400">Poisson arrival</span></div><RateStages benchmark={customBenchmark || displayBenchmark} setBenchmark={setCustomBenchmark} /></> : displayBenchmark?.matrix?.length ? <><div className="flex gap-2"><span className="rounded-full border border-violet-500/25 bg-violet-500/10 px-2 py-1 text-[9px] text-violet-200">Concurrency</span><span className="rounded-full border border-slate-700 px-2 py-1 text-[9px] text-slate-400">Closed-loop</span></div><p className="text-xs text-slate-300">Edit concurrency and request counts in the request matrix.</p></> : <p className="text-xs text-slate-400">Load is defined by the selected repository profile or custom YAML.</p>}
                    <p className="border-t border-slate-800 pt-3 text-[10px] leading-4 text-slate-500">Stages are executed inside each run and do not multiply the run count.</p></div>
            </section>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
            <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25"><SectionHeader icon={CircleGauge} eyebrow="05 · Execution" title="Execution" /><div className="grid gap-3 p-5 sm:grid-cols-[1.25fr_.75fr_.75fr]"><div className="rounded-lg border border-cyan-500/25 bg-cyan-500/[0.05] p-3"><p className="text-xs font-semibold text-cyan-200">Sequential</p><p className="mt-1 text-[9px] leading-4 text-slate-400">Run selected targets one after another to avoid shared-resource interference.</p></div><Field label="Warm-up requests"><input type="number" min="0" max="50" className={inputClass} value={displayBenchmark?.warmup_requests ?? 0} onChange={(event) => setCustomBenchmark((current) => ({ ...current, warmup_requests: Number(event.target.value) }))} /></Field><Field label="Timeout" hint="seconds"><input type="number" min="1" className={inputClass} value={displayBenchmark?.wait_timeout_seconds ?? 7200} onChange={(event) => setCustomBenchmark((current) => ({ ...current, wait_timeout_seconds: Number(event.target.value) }))} /></Field></div></section>
            <section className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/25"><SectionHeader icon={ShieldCheck} eyebrow="06 · SLO / Validity" title="Define acceptable performance" description="A stage passes only when it is valid and meets the selected thresholds." /><div className="space-y-4 p-5"><Field label="Minimum success rate" hint="Failed requests beyond this threshold mark the stage FAIL."><div className="relative"><input type="number" min="0" max="100" step="0.1" className={`${inputClass} pr-8`} value={minimumSuccessRate} onChange={(event) => setMinimumSuccessRate(Number(event.target.value))} /><span className="absolute right-3 top-4 text-[10px] text-slate-500">%</span></div></Field><div className="grid grid-cols-3 gap-2 text-center text-[9px]"><span className="rounded-md bg-emerald-500/10 px-2 py-2 text-emerald-300">PASS<br /><em className="not-italic text-slate-500">valid + SLO met</em></span><span className="rounded-md bg-rose-500/10 px-2 py-2 text-rose-300">FAIL<br /><em className="not-italic text-slate-500">valid + SLO missed</em></span><span className="rounded-md bg-amber-500/10 px-2 py-2 text-amber-300">INVALID<br /><em className="not-italic text-slate-500">result not trusted</em></span></div></div></section>
        </div>

        <details className="group rounded-xl border border-slate-800 bg-slate-950/25"><summary className="flex cursor-pointer list-none items-center justify-between px-5 py-4"><span className="flex items-center gap-3"><Settings2 className="h-4 w-4 text-slate-500" /><span><strong className="block text-xs text-slate-200">Advanced</strong><em className="mt-0.5 block text-[9px] font-normal not-italic text-slate-500">Harness and monitoring</em></span></span><ChevronDown className="h-4 w-4 text-slate-500 transition group-open:rotate-180" /></summary><div className="grid gap-3 border-t border-slate-800 p-5 sm:grid-cols-3"><Field label="Harness"><select className={inputClass} value={displayBenchmark?.harness || "inference-perf"} onChange={(event) => setCustomBenchmark((current) => ({ ...current, harness: event.target.value }))}><option>inference-perf</option></select></Field><Field label="Harness workers"><input type="number" min="1" max="32" className={inputClass} value={displayBenchmark?.parallelism ?? 1} onChange={(event) => setCustomBenchmark((current) => ({ ...current, parallelism: Number(event.target.value) }))} /></Field><div><p className="text-[11px] font-medium text-slate-300">Monitoring</p><div className="mt-1 flex h-10 items-center justify-between rounded-lg border border-emerald-500/20 bg-emerald-500/[0.05] px-3 text-xs"><span>Collect metrics and logs</span><span className="text-emerald-300">On</span></div></div></div></details>

        <section className="overflow-hidden rounded-xl border border-cyan-500/20 bg-gradient-to-r from-cyan-500/[0.07] to-blue-500/[0.03]"><div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4"><div><p className="text-sm font-semibold text-slate-100">Execution plan · {targetCount} target{targetCount === 1 ? "" : "s"} × {tests.length} test{tests.length === 1 ? "" : "s"} = {runCount} run{runCount === 1 ? "" : "s"}</p><p className="mt-1 text-[10px] text-slate-500">A run is one target receiving one complete test, including all load stages shown above.</p></div><div className="flex items-center gap-2 text-[10px] text-emerald-300"><ShieldCheck className="h-4 w-4" />Sequential order</div></div><ol className="divide-y divide-slate-800/80 border-t border-slate-800/80">{runMatrix.map((row, index) => <li key={`${row.configuration}-${row.test}-${index}`} className="grid gap-1 px-5 py-3 text-[10px] sm:grid-cols-[44px_1fr_1fr_auto]"><span className="text-slate-600">Run {index + 1}</span><strong className="text-slate-200">{row.configuration}</strong><span className="text-slate-400">{row.test}</span><span className="text-cyan-300">{row.type}</span></li>)}</ol></section>
    </div>;
}
