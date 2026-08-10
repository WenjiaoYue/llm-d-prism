import { useEffect, useState } from 'react';
import { AlertTriangle, Copy, ExternalLink, Play, Plus, RefreshCw, Send, Square, Trash2, X } from 'lucide-react';

const initialGuide = {
    guide_ref: 'optimized-baseline',
    model_id: 'qwen3',
    deployment_config: { hardware_name: 'H100', accelerator_count: 8, inference_tool: 'llm-d' },
};

const initialWorkload = { workload_id: 'interactive-short', version: 'v1', avg_input_tokens: 128, avg_output_tokens: 32, qps: 1 };
const publicationEnabled = import.meta.env.VITE_PRISM_RESULT_PUBLICATION_ENABLED === 'true';

async function controlPlane(path, options = {}) {
    const response = await fetch(`/api/control-plane/${path}`, {
        headers: { 'content-type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.detail || payload.error || 'Control-plane request failed');
        error.requestId = payload.request_id || response.headers.get('x-request-id');
        throw error;
    }
    return payload;
}

function Field({ label, value, onChange, type = 'text' }) {
    return <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-slate-400">
        {label}
        <input type={type} value={value} onChange={event => onChange(event.target.value)} className="h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-sm text-slate-100 outline-none focus:border-emerald-500" />
    </label>;
}

export default function EvaluateWorkspace({ onNavigate, initialWorkloadId }) {
    const [name, setName] = useState('Evaluate baseline');
    const [guides, setGuides] = useState([initialGuide]);
    const [guideCatalog, setGuideCatalog] = useState([]);
    const [templates, setTemplates] = useState([]);
    const [workloads, setWorkloads] = useState([initialWorkload]);
    const [preview, setPreview] = useState(null);
    const [runs, setRuns] = useState([]);
    const [selectedRun, setSelectedRun] = useState(null);
    const [results, setResults] = useState(null);
    const [selectedCase, setSelectedCase] = useState(null);
    const [publication, setPublication] = useState(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState(null);

    const payload = () => ({
        name,
        guides,
        workloads: workloads.map(workload => ({
            ...workload,
            avg_input_tokens: Number(workload.avg_input_tokens),
            avg_output_tokens: Number(workload.avg_output_tokens),
            qps: Number(workload.qps),
        })),
    });
    const loadRuns = async () => {
        try { setRuns((await controlPlane('evaluate/runs')).items || []); } catch (nextError) { setError(nextError); }
    };
    const loadGuides = async () => {
        try {
            const items = (await controlPlane('evaluate/guides')).items || [];
            setGuideCatalog(items);
            if (items.length) {
                setGuides(currentGuides => currentGuides.map(currentGuide => (
                    items.some(item => item.guide_id === currentGuide.guide_ref)
                        ? currentGuide
                        : { ...currentGuide, guide_ref: items[0].guide_id }
                )));
            }
        } catch (nextError) { setError(nextError); }
    };
    const loadTemplates = async () => {
        try {
            const items = (await controlPlane('workloads')).items || [];
            setTemplates(items.map(item => ({
                id: `${item.workload_id}@${item.version}`,
                name: item.name,
                workload: { catalog_id: item.workload_id, ...item.workload },
            })));
        } catch (nextError) { setError(nextError); }
    };
    const updateGuide = (index, update) => setGuides(current => current.map((guide, guideIndex) => guideIndex === index ? { ...guide, ...update } : guide));
    const updateWorkload = (index, update) => setWorkloads(current => current.map((workload, workloadIndex) => workloadIndex === index ? { ...workload, ...update } : workload));
    const addGuide = () => setGuides(current => [...current, { ...initialGuide, guide_ref: guideCatalog[0]?.guide_id || initialGuide.guide_ref }]);
    const addWorkload = () => setWorkloads(current => [...current, { ...initialWorkload, workload_id: `workload-${current.length + 1}` }]);
    const duplicateWorkload = index => setWorkloads(current => {
        const source = current[index];
        return [...current, { ...source, workload_id: `${source.workload_id}-copy` }];
    });
    const applyTemplate = templateId => {
        const template = templates.find(item => item.id === templateId);
        if (template?.workload) setWorkloads(current => [...current, { ...template.workload }]);
    };
    const selectRun = async run => {
        setSelectedRun(run);
        setSelectedCase(null);
        setError(null);
        try {
            const [nextResults, nextPublication] = await Promise.all([
                controlPlane(`evaluate/runs/${run.id}/results`),
                publicationEnabled ? controlPlane(`evaluate/runs/${run.id}/publication`).catch(() => null) : Promise.resolve(null),
            ]);
            setResults(nextResults);
            setPublication(nextPublication);
        } catch (nextError) { setError(nextError); }
    };
    useEffect(() => { loadRuns(); loadGuides(); loadTemplates(); }, []);
    useEffect(() => {
        if (!initialWorkloadId || !templates.length) return;
        const template = templates.find(item => item.workload.catalog_id === initialWorkloadId);
        if (!template) return;
        setWorkloads(current => {
            if (current.some(item => item.catalog_id === initialWorkloadId)) return current;
            const isDefault = current.length === 1 && current[0].workload_id === initialWorkload.workload_id;
            return isDefault ? [{ ...template.workload }] : [...current, { ...template.workload }];
        });
    }, [initialWorkloadId, templates]);

    const previewRun = async () => {
        setLoading(true); setError(null);
        try { setPreview(await controlPlane('evaluate/runs:preview', { method: 'POST', body: JSON.stringify(payload()) })); }
        catch (nextError) { setError(nextError); } finally { setLoading(false); }
    };
    const createRun = async () => {
        setLoading(true); setError(null);
        try {
            const run = await controlPlane('evaluate/runs', { method: 'POST', body: JSON.stringify(payload()) });
            await loadRuns();
            await selectRun(run);
        } catch (nextError) { setError(nextError); } finally { setLoading(false); }
    };
    const cancelRun = async () => {
        if (!selectedRun) return;
        setLoading(true); setError(null);
        try { const run = await controlPlane(`evaluate/runs/${selectedRun.id}:cancel`, { method: 'POST' }); await loadRuns(); await selectRun(run); }
        catch (nextError) { setError(nextError); } finally { setLoading(false); }
    };
    const publishRun = async () => {
        if (!selectedRun) return;
        setLoading(true); setError(null);
        try { setPublication(await controlPlane(`evaluate/runs/${selectedRun.id}:publish`, { method: 'POST', body: JSON.stringify({ target_state: 'submitted_pending_review' }) })); }
        catch (nextError) { setError(nextError); } finally { setLoading(false); }
    };
    const retryCase = async caseId => {
        if (!selectedRun) return;
        setLoading(true); setError(null);
        try {
            const run = await controlPlane(`evaluate/runs/${selectedRun.id}/cases/${caseId}:retry`, { method: 'POST' });
            await loadRuns();
            await selectRun(run);
        } catch (nextError) { setError(nextError); } finally { setLoading(false); }
    };

    return <section className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-6 py-8 text-slate-100">
        <header className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
            <div><p className="text-xs font-semibold uppercase tracking-[0.16em] text-emerald-400">Optimization</p><h1 className="mt-1 text-2xl font-semibold">Evaluate</h1></div>
            <button title="Refresh runs" onClick={loadRuns} className="grid h-9 w-9 place-items-center rounded-md border border-slate-700 text-slate-300 hover:bg-slate-800"><RefreshCw size={16} /></button>
        </header>
        {error && <div className="flex items-start justify-between gap-3 border border-rose-800 bg-rose-950/40 px-3 py-2 text-sm text-rose-100"><span>{error.message}{error.requestId ? ` (request ${error.requestId})` : ''}</span><button title="Dismiss error" onClick={() => setError(null)}><X size={16} /></button></div>}
        {selectedRun && results && <section className="grid gap-3 border border-slate-800 bg-slate-900/30 p-4 md:grid-cols-2"><div><h2 className="text-sm font-semibold">Guide comparison</h2><div className="mt-2 space-y-1 text-sm">{(results.guide_comparison || []).map(item => <div key={item.guide_ref} className="flex justify-between border-b border-slate-800 py-1"><span>{item.guide_ref}</span><span className="text-slate-400">{item.average_throughput_rps ?? '-'} rps · {item.succeeded_cases} ok · {item.failed_cases} failed</span></div>)}</div></div><div><h2 className="text-sm font-semibold">Workload breakdown</h2><div className="mt-2 space-y-1 text-sm">{(results.workload_breakdown || []).map(item => <div key={item.workload_id} className="flex justify-between border-b border-slate-800 py-1"><span>{item.workload_id}</span><span className="text-slate-400">{item.succeeded_cases} ok · {item.failed_cases} failed</span></div>)}</div>{(() => { const failed = (results.matrix || []).flatMap(row => row.cells).find(cell => cell.failure); return failed ? <button disabled={loading} onClick={() => retryCase(failed.case_id)} className="mt-3 border border-rose-800 px-3 py-2 text-sm text-rose-200 hover:bg-rose-950/40 disabled:opacity-40">Retry failed case</button> : null; })()}</div></section>}
        {selectedRun && results && <section className="border border-slate-800 bg-slate-900/30 p-4"><h2 className="text-sm font-semibold">Inspect RunCase</h2><div className="mt-3 flex flex-wrap gap-2">{(results.matrix || []).flatMap(row => row.cells.map(cell => <button key={cell.case_id} onClick={() => setSelectedCase(cell)} className={`border px-3 py-2 text-left text-xs ${selectedCase?.case_id === cell.case_id ? 'border-emerald-600 bg-emerald-950/40 text-emerald-100' : 'border-slate-700 text-slate-300 hover:bg-slate-800'}`}><span className="block font-medium">{cell.guide_ref} / {row.workload_id}</span><span className="text-slate-500">attempt {cell.attempt} · {cell.status}</span></button>))}</div></section>}
        {selectedCase && <section className="grid gap-4 border border-slate-800 bg-slate-900/30 p-4 text-sm lg:grid-cols-2"><div><div className="flex items-center justify-between"><h2 className="font-semibold">RunCase detail</h2><button title="Close RunCase detail" onClick={() => setSelectedCase(null)} className="text-slate-400 hover:text-white"><X size={16} /></button></div><dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs"><dt className="text-slate-500">Guide</dt><dd>{selectedCase.guide_ref}{selectedCase.guide_variant ? ` (${selectedCase.guide_variant})` : ''}</dd><dt className="text-slate-500">Workload</dt><dd className="flex items-center gap-2">{selectedCase.workload_snapshot?.workload_id}<button title="Open workload in Catalog" onClick={() => onNavigate('workload-catalog', { workload: selectedCase.workload_snapshot?.workload_id })} className="text-emerald-400 hover:text-emerald-300"><ExternalLink size={14} /></button></dd><dt className="text-slate-500">Case</dt><dd className="break-all font-mono">{selectedCase.case_id}</dd><dt className="text-slate-500">Input hash</dt><dd className="break-all font-mono">{selectedCase.input_hash}</dd><dt className="text-slate-500">Started</dt><dd>{selectedCase.started_at || '-'}</dd><dt className="text-slate-500">Finished</dt><dd>{selectedCase.finished_at || '-'}</dd></dl>{selectedCase.failure && <div className="mt-4 border border-rose-900 bg-rose-950/20 p-3 text-xs text-rose-100"><strong>{selectedCase.failure.title}</strong><p className="mt-1">{selectedCase.failure.detail || selectedCase.failure.code}</p></div>}</div><div className="space-y-3"><details open><summary className="cursor-pointer font-medium">Configuration snapshot</summary><pre className="mt-2 max-h-44 overflow-auto border border-slate-800 bg-slate-950 p-2 text-xs text-slate-300">{JSON.stringify({ guide: selectedCase.guide_deployment_config, workload: selectedCase.workload_snapshot, sla: selectedCase.sla_snapshot, workload_snapshot_hash: selectedCase.workload_snapshot_hash }, null, 2)}</pre></details><details><summary className="cursor-pointer font-medium">Artifacts and evidence</summary><pre className="mt-2 max-h-44 overflow-auto border border-slate-800 bg-slate-950 p-2 text-xs text-slate-300">{JSON.stringify({ artifacts: selectedCase.result?.artifact_refs || [], evidence: selectedCase.result?.evidence_refs || [] }, null, 2)}</pre></details><details><summary className="cursor-pointer font-medium">Retry lineage</summary><pre className="mt-2 max-h-44 overflow-auto border border-slate-800 bg-slate-950 p-2 text-xs text-slate-300">{JSON.stringify(selectedCase.retry_lineage, null, 2)}</pre></details></div></section>}
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.25fr)_minmax(20rem,0.75fr)]">
            <div className="border border-slate-800 bg-slate-900/30 p-4">
                <div className="mb-4 flex items-center justify-between gap-3">
                    <h2 className="font-semibold">Guide and shared workload matrix</h2>
                    <span className="text-xs text-slate-500">{guides.length} guides x {workloads.length} workloads</span>
                </div>
                <Field label="Run name" value={name} onChange={setName} />
                <div className="mt-4 space-y-3">
                    <div className="flex items-center justify-between"><h3 className="text-sm font-medium">Approved guides</h3><button title="Add approved guide" onClick={addGuide} className="grid h-8 w-8 place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800"><Plus size={15} /></button></div>
                    {guides.map((guide, index) => <div key={`guide-${index}`} className="grid gap-3 border border-slate-800 p-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                        <label className="flex min-w-0 flex-col gap-1 text-xs font-medium text-slate-400">Approved guide<select value={guide.guide_ref} onChange={event => updateGuide(index, { guide_ref: event.target.value })} disabled={!guideCatalog.length} className="h-9 rounded-md border border-slate-700 bg-slate-950 px-2 text-sm text-slate-100 outline-none focus:border-emerald-500 disabled:opacity-50">{guideCatalog.length ? guideCatalog.map(item => <option key={item.guide_id} value={item.guide_id}>{item.guide_id}{item.capabilities?.variant ? ` (${item.capabilities.variant})` : ''}</option>) : <option>Loading approved guides</option>}</select></label>
                        <Field label="Model" value={guide.model_id} onChange={value => updateGuide(index, { model_id: value })} />
                        <button title="Remove guide" disabled={guides.length === 1} onClick={() => setGuides(current => current.filter((_, guideIndex) => guideIndex !== index))} className="grid h-9 w-9 self-end place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-40"><Trash2 size={15} /></button>
                    </div>)}
                </div>
                <div className="mt-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="text-sm font-medium">Shared workloads</h3><div className="flex items-center gap-2"><label className="text-xs text-slate-400">Profile<select aria-label="Workload profile" defaultValue="" onChange={event => { applyTemplate(event.target.value); event.target.value = ''; }} className="ml-2 h-8 border border-slate-700 bg-slate-950 px-2 text-sm text-slate-100"><option value="">Add profile</option>{templates.map(template => <option key={template.id} value={template.id}>{template.name}</option>)}</select></label><button title="Add shared workload" onClick={addWorkload} className="grid h-8 w-8 place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800"><Plus size={15} /></button></div></div>
                    {workloads.map((workload, index) => <div key={`workload-${index}`} className="grid gap-3 border border-slate-800 p-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto_auto]">
                        <Field label="Workload ID" value={workload.workload_id} onChange={value => updateWorkload(index, { workload_id: value, catalog_id: undefined })} />
                        <Field label="Input tokens" type="number" value={workload.avg_input_tokens} onChange={value => updateWorkload(index, { avg_input_tokens: value })} />
                        <Field label="Output tokens" type="number" value={workload.avg_output_tokens} onChange={value => updateWorkload(index, { avg_output_tokens: value })} />
                        <button title="Duplicate workload" onClick={() => duplicateWorkload(index)} className="grid h-9 w-9 self-end place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800"><Copy size={15} /></button>
                        <button title="Remove workload" disabled={workloads.length === 1} onClick={() => setWorkloads(current => current.filter((_, workloadIndex) => workloadIndex !== index))} className="grid h-9 w-9 self-end place-items-center border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-40"><Trash2 size={15} /></button>
                    </div>)}
                </div>
                <div className="mt-4 flex flex-wrap gap-2"><button onClick={previewRun} disabled={loading} className="inline-flex h-9 items-center gap-2 rounded-md border border-slate-700 px-3 text-sm hover:bg-slate-800"><Play size={15} />Preview matrix</button><button onClick={createRun} disabled={loading || !preview?.can_create} className="inline-flex h-9 items-center gap-2 rounded-md bg-emerald-600 px-3 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"><Send size={15} />Create run</button></div>
                {preview && <div className="mt-4 space-y-3 border border-slate-800 bg-slate-950/50 p-3 text-sm"><div className="grid grid-cols-3 text-center"><div className="p-2"><div className="text-slate-500">RunCases</div><strong>{preview.case_count}</strong></div><div className="border-x border-slate-800 p-2"><div className="text-slate-500">Estimate</div><strong>{preview.estimated_duration_seconds}s</strong></div><div className="p-2"><div className="text-slate-500">Compatibility</div><strong className={preview.can_create ? 'text-emerald-400' : 'text-rose-400'}>{preview.can_create ? 'Ready' : 'Blocked'}</strong></div></div><div className="flex flex-wrap gap-2 text-xs text-slate-400"><span>{preview.estimated_resources?.execution_model}</span><span>{preview.estimated_resources?.maximum_parallel_cases} parallel case</span></div>{preview.budget_warnings?.map(warning => <div key={warning} className="flex items-center gap-2 border border-amber-900/70 bg-amber-950/30 px-2 py-1 text-xs text-amber-200"><AlertTriangle size={14} />{warning}</div>)}{preview.matrix?.some(cell => !cell.compatible) && <div className="space-y-1 text-xs text-rose-200">{preview.matrix.filter(cell => !cell.compatible).map(cell => <p key={`${cell.guide_id}-${cell.workload_id}`}>{cell.reason}</p>)}</div>}</div>}
            </div>
            <aside className="border border-slate-800 bg-slate-900/30"><div className="border-b border-slate-800 px-4 py-3 text-sm font-semibold">Evaluate runs</div><div className="max-h-[27rem] overflow-auto">{runs.length === 0 ? <p className="p-4 text-sm text-slate-500">No Evaluate runs yet.</p> : runs.map(run => <button key={run.id} onClick={() => selectRun(run)} className={`flex w-full flex-col border-b border-slate-800 px-4 py-3 text-left hover:bg-slate-800/70 ${selectedRun?.id === run.id ? 'bg-slate-800' : ''}`}><span className="truncate text-sm font-medium">{run.input_spec?.name || run.id}</span><span className="mt-1 flex justify-between text-xs text-slate-500"><span>{run.cases?.length || 0} cases</span><span>{run.status}</span></span></button>)}</div></aside>
        </div>
        {selectedRun && <section className="border border-slate-800 bg-slate-900/30"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3"><div><h2 className="font-semibold">{selectedRun.input_spec?.name || selectedRun.id}</h2><p className="mt-1 text-xs text-slate-500">{selectedRun.status} · {selectedRun.id}</p></div><div className="flex gap-2"><button title="Cancel queued run" disabled={loading || !['draft', 'queued'].includes(selectedRun.status)} onClick={cancelRun} className="grid h-9 w-9 place-items-center rounded-md border border-slate-700 text-slate-300 disabled:opacity-40"><Square size={14} /></button>{publicationEnabled && <button disabled={loading} onClick={publishRun} className="inline-flex h-9 items-center gap-2 rounded-md border border-emerald-700 px-3 text-sm text-emerald-300 hover:bg-emerald-950/50"><Send size={15} />Publish</button>}{publicationEnabled && publication?.prism_run_id && <button title="Open Result Store" onClick={() => onNavigate('results-store')} className="grid h-9 w-9 place-items-center rounded-md border border-slate-700 text-slate-300"><ExternalLink size={15} /></button>}</div></div><div className="overflow-x-auto"><table className="w-full min-w-[54rem] text-left text-sm"><thead className="bg-slate-950/60 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-4 py-3">Guide</th><th className="px-4 py-3">Workload</th><th className="px-4 py-3">Attempt</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Throughput</th><th className="px-4 py-3">Evidence</th><th className="px-4 py-3">Failure</th></tr></thead><tbody>{(results?.matrix || []).flatMap(row => row.cells.map(cell => <tr key={cell.case_id} className="border-t border-slate-800"><td className="px-4 py-3">{cell.guide_ref}</td><td className="px-4 py-3">{row.workload_id}</td><td className="px-4 py-3">{cell.attempt}</td><td className="px-4 py-3">{cell.status}</td><td className="px-4 py-3">{cell.result?.metrics?.throughput_tps ?? cell.result?.metrics?.throughput_rps ?? '—'}</td><td className="px-4 py-3 text-slate-400">{cell.result ? `${cell.result.artifact_refs?.length || 0} artifacts · ${cell.result.evidence_refs?.length || 0} evidence` : '—'}</td><td className="px-4 py-3 text-rose-300">{cell.failure?.code || '—'}</td></tr>))}</tbody></table></div>{publicationEnabled && publication && <div className="border-t border-slate-800 px-4 py-3 text-sm text-slate-400">Publication: <span className={publication.status === 'submitted' ? 'text-emerald-400' : 'text-amber-400'}>{publication.status}</span>{publication.prism_run_id ? ` · Prism run ${publication.prism_run_id}` : ''}{publication.failure_detail ? ` · ${publication.failure_detail}` : ''}</div>}</section>}
    </section>;
}