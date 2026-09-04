import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Box, CheckCircle2, ChevronDown, Cpu, Database, Rocket, Sparkles } from 'lucide-react';
import { Button, Input, ModuleHeader, ModulePage } from './ui';

const MODELS = [
    { id: 'qwen3-0.6b', repository: 'Qwen/Qwen3-0.6B', name: 'Qwen3 0.6B', family: 'Qwen3', parameters: '0.6B', sizeGiB: 1.2, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'qwen3-8b', repository: 'Qwen/Qwen3-8B', name: 'Qwen3 8B', family: 'Qwen3', parameters: '8B', sizeGiB: 16, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'qwen3-32b', repository: 'Qwen/Qwen3-32B', name: 'Qwen3 32B', family: 'Qwen3', parameters: '32B', sizeGiB: 64, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'llama-3.1-8b', repository: 'meta-llama/Llama-3.1-8B-Instruct', name: 'Llama 3.1 8B', family: 'Meta Llama', parameters: '8B', sizeGiB: 16, type: 'Text generation', context: '128K', category: 'Text', vllmSupported: true },
    { id: 'llama-3.3-70b', repository: 'meta-llama/Llama-3.3-70B-Instruct', name: 'Llama 3.3 70B', family: 'Meta Llama', parameters: '70B', sizeGiB: 140, type: 'Text generation', context: '128K', category: 'Text', vllmSupported: true },
    { id: 'mistral-small-24b', repository: 'mistralai/Mistral-Small-24B-Instruct-2501', name: 'Mistral Small 24B', family: 'Mistral', parameters: '24B', sizeGiB: 48, type: 'Text generation', context: '32K', category: 'Text', vllmSupported: true },
    { id: 'gemma-3-27b', repository: 'google/gemma-3-27b-it', name: 'Gemma 3 27B', family: 'Google Gemma', parameters: '27B', sizeGiB: 54, type: 'Vision language', context: '128K', category: 'Vision', vllmSupported: true },
    { id: 'phi-4', repository: 'microsoft/phi-4', name: 'Phi-4 14B', family: 'Microsoft Phi', parameters: '14B', sizeGiB: 28, type: 'Text generation', context: '16K', category: 'Text', vllmSupported: true },
    { id: 'qwen2.5-vl-7b', repository: 'Qwen/Qwen2.5-VL-7B-Instruct', name: 'Qwen2.5-VL 7B', family: 'Qwen Vision', parameters: '7B', sizeGiB: 14, type: 'Vision language', context: '32K', category: 'Vision', vllmSupported: true },
    { id: 'deepseek-r1-7b', repository: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', name: 'DeepSeek-R1 7B', family: 'DeepSeek R1', parameters: '7B', sizeGiB: 14, type: 'Reasoning', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'deepseek-r1-32b', repository: 'deepseek-ai/DeepSeek-R1-Distill-Qwen-32B', name: 'DeepSeek-R1 32B', family: 'DeepSeek R1', parameters: '32B', sizeGiB: 64, type: 'Reasoning', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'deepseek-v3-671b', repository: 'deepseek-ai/DeepSeek-V3', name: 'DeepSeek-V3 671B', family: 'DeepSeek V3', parameters: '671B / 37B active', sizeGiB: 670, type: 'Mixture of experts', context: '128K', category: 'Reasoning', vllmSupported: true },
    { id: 'qwen3-embedding-0.6b', repository: 'Qwen/Qwen3-Embedding-0.6B', name: 'Qwen3 Embedding 0.6B', family: 'Qwen Embedding', parameters: '0.6B', sizeGiB: 1.2, type: 'Text encoder', context: '32K', category: 'Encoder', vllmSupported: true },
    { id: 'bge-m3', repository: 'BAAI/bge-m3', name: 'BGE-M3', family: 'BAAI', parameters: '568M', sizeGiB: 1.1, type: 'Text encoder', context: '8K', category: 'Encoder', vllmSupported: true },
    { id: 'qwen3-reranker-0.6b', repository: 'Qwen/Qwen3-Reranker-0.6B', name: 'Qwen3 Reranker 0.6B', family: 'Qwen Reranker', parameters: '0.6B', sizeGiB: 1.2, type: 'Rerank', context: '32K', category: 'Rerank', vllmSupported: true },
    { id: 'bge-reranker-v2-m3', repository: 'BAAI/bge-reranker-v2-m3', name: 'BGE Reranker v2-m3', family: 'BAAI', parameters: '568M', sizeGiB: 1.1, type: 'Rerank', context: '8K', category: 'Rerank', vllmSupported: true },
    { id: 'sdxl-base-1.0', repository: 'stabilityai/stable-diffusion-xl-base-1.0', name: 'Stable Diffusion XL', family: 'Stability AI', parameters: '3.5B', sizeGiB: 7, type: 'Text to image', context: 'N/A', category: 'Image generation', runtime: 'Diffusers' },
    { id: 'flux.1-schnell', repository: 'black-forest-labs/FLUX.1-schnell', name: 'FLUX.1 Schnell', family: 'Black Forest Labs', parameters: '12B', sizeGiB: 24, type: 'Text to image', context: 'N/A', category: 'Image generation', runtime: 'Diffusers' },
    { id: 'kokoro-82m', repository: 'hexgrad/Kokoro-82M', name: 'Kokoro 82M', family: 'Kokoro', parameters: '82M', sizeGiB: 0.2, type: 'Text to speech', context: 'N/A', category: 'Speech', runtime: 'Kokoro' },
    { id: 'whisper-large-v3-turbo', repository: 'openai/whisper-large-v3-turbo', name: 'Whisper Large v3 Turbo', family: 'OpenAI Whisper', parameters: '809M', sizeGiB: 1.6, type: 'Speech to text', context: 'N/A', category: 'Speech', runtime: 'Transformers' },
    { id: 'clip-vit-large-patch14', repository: 'openai/clip-vit-large-patch14', name: 'CLIP ViT-L/14', family: 'OpenAI CLIP', parameters: '428M', sizeGiB: 0.9, type: 'Image encoder', context: 'N/A', category: 'Image encoder', runtime: 'Transformers' },
    { id: 'sdxl-vae-fp16-fix', repository: 'madebyollin/sdxl-vae-fp16-fix', name: 'SDXL VAE FP16', family: 'Stability AI', parameters: '83M', sizeGiB: 0.2, type: 'VAE', context: 'N/A', category: 'VAE', runtime: 'Diffusers' },
];

const CATEGORIES = ['All', ...new Set(MODELS.map((model) => model.category))];

const formatDefaultName = (model) => `${model.id}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
const GiB = 1024 ** 3;

function standardRecommendation(model, hardware) {
    const availableGpus = hardware?.usableGpuCount ?? hardware?.availableGpuCount ?? 0;
    const totalVramGiB = (hardware?.vramBytes || 0) / GiB;
    const vramPerGpuGiB = availableGpus > 0 ? totalVramGiB / availableGpus : 0;
    const requiredVramGiB = model.sizeGiB * 1.2;
    const tensorParallelism = vramPerGpuGiB > 0 ? Math.max(1, Math.ceil(requiredVramGiB / vramPerGpuGiB)) : 1;
    const replicas = availableGpus >= tensorParallelism
        ? Math.min(4, Math.floor(availableGpus / tensorParallelism))
        : 1;
    return {
        tensorParallelism,
        replicas,
        maxModelLen: model.context === '128K' ? 8192 : 4096,
        cpuOffload: requiredVramGiB > totalVramGiB && totalVramGiB > 0,
        availableGpus,
        vramPerGpuGiB,
    };
}

function ModelCard({ model, onSelect }) {
    return (
        <button
            type="button"
            onClick={() => onSelect(model)}
            className="group flex min-h-52 flex-col rounded-lg border border-slate-800 bg-slate-900/70 p-5 text-left transition hover:border-cyan-400/60 hover:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-cyan-400"
        >
            <div className="flex items-start justify-between gap-4">
                <div>
                    <p className="text-xs font-medium uppercase text-cyan-300">{model.family}</p>
                    <h2 className="mt-2 text-lg font-semibold text-white">{model.name}</h2>
                </div>
                <Box size={19} className="text-slate-500 transition group-hover:text-cyan-300" aria-hidden="true" />
            </div>
            <dl className="mt-5 grid grid-cols-2 gap-x-3 gap-y-4 text-xs">
                <div><dt className="text-slate-500">Parameters</dt><dd className="mt-1 text-slate-200">{model.parameters}</dd></div>
                <div><dt className="text-slate-500">Weights</dt><dd className="mt-1 text-slate-200">{model.sizeGiB} GiB</dd></div>
                <div><dt className="text-slate-500">Type</dt><dd className="mt-1 text-slate-200">{model.type}</dd></div>
                <div><dt className="text-slate-500">Context</dt><dd className="mt-1 text-slate-200">{model.context}</dd></div>
            </dl>
        </button>
    );
}

export default function ModelMarketPage({ onNavigate }) {
    const [selected, setSelected] = useState(null);
    const [category, setCategory] = useState('All');
    const [deployName, setDeployName] = useState('');
    const [cluster, setCluster] = useState('');
    const [replicas, setReplicas] = useState(1);
    const [mode, setMode] = useState('standard');
    const [storageType, setStorageType] = useState('local-cache');
    const [vllm, setVllm] = useState({
        gpuMemoryUtilization: 0.9,
        maxModelLen: null,
        maxNumSeqs: 256,
        maxNumBatchedTokens: 8192,
        enablePrefixCaching: true,
        enforceEager: false,
    });
    const [vllmParametersOpen, setVllmParametersOpen] = useState(false);
    const [environmentOpen, setEnvironmentOpen] = useState(false);
    const [useClusterProxy, setUseClusterProxy] = useState(true);
    const [proxy, setProxy] = useState({ httpProxy: '', httpsProxy: '', noProxy: '' });
    const [clusters, setClusters] = useState([]);
    const [hardware, setHardware] = useState(null);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let cancelled = false;
        fetch('/api/cluster/clusters')
            .then(async (response) => {
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(payload.detail || 'Unable to load clusters');
                if (!cancelled) {
                    const items = payload.items || [];
                    setClusters(items);
                    setCluster((current) => current || items.find((item) => item.ready)?.id || '');
                }
            })
            .catch((failure) => !cancelled && setError(failure.message));
        return () => { cancelled = true; };
    }, []);

    const plan = useMemo(() => selected && standardRecommendation(selected, hardware), [selected, hardware]);
    const visibleModels = useMemo(() => MODELS.filter((model) => category === 'All' || model.category === category), [category]);
    const availableGpuCount = hardware?.usableGpuCount ?? hardware?.availableGpuCount;
    const hasGpuCapacity = Number.isInteger(availableGpuCount);
    const requestedGpuCount = plan ? replicas * plan.tensorParallelism : 0;
    const topologyError = hasGpuCapacity && plan && (plan.tensorParallelism > availableGpuCount || requestedGpuCount > availableGpuCount)
        ? `This topology needs ${requestedGpuCount} GPUs (${replicas} replica${replicas === 1 ? '' : 's'} x TP ${plan.tensorParallelism}), but the cluster has ${availableGpuCount} available.`
        : '';

    useEffect(() => {
        if (!cluster) {
            setHardware(null);
            return undefined;
        }
        let cancelled = false;
        fetch(`/api/cluster/overview?clusterId=${encodeURIComponent(cluster)}`)
            .then(async (response) => {
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(payload.detail || 'Unable to load cluster hardware');
                if (!cancelled) setHardware(payload.kubernetes?.hardware || null);
            })
            .catch((failure) => !cancelled && setError(failure.message));
        return () => { cancelled = true; };
    }, [cluster]);

    useEffect(() => {
        if (selected && hardware) setReplicas(plan.replicas);
    }, [selected, hardware, plan]);

    const chooseModel = (model) => {
        setSelected(model);
        setDeployName(formatDefaultName(model));
        setReplicas(standardRecommendation(model, hardware).replicas);
        const isPoolingModel = ['Encoder', 'Rerank'].includes(model.category);
        setVllm((current) => ({
            ...current,
            maxModelLen: standardRecommendation(model, hardware).maxModelLen,
            maxNumSeqs: isPoolingModel ? 512 : 256,
            maxNumBatchedTokens: isPoolingModel ? 16384 : 8192,
            enablePrefixCaching: !isPoolingModel,
        }));
    };

    const submit = async () => {
        setError('');
        const params = new URLSearchParams({
            model: selected.repository,
            deployName,
            cluster,
            replicas: String(replicas),
            storageType,
            mode,
            tp: String(plan.tensorParallelism),
        });
        if (mode === 'standard' && topologyError) {
            setError(`${topologyError} Change the replica count or select a cluster with enough capacity.`);
            return;
        }
        if (mode === 'advanced') {
            sessionStorage.setItem('prism_model_market_draft', JSON.stringify(Object.fromEntries(params)));
            onNavigate('optimization-explore');
            return;
        }
        if (mode === 'agentic') {
            onNavigate('optimization-deployments');
            return;
        }
        setSubmitting(true);
        try {
            const sessionResponse = await fetch(`/api/cluster/session?clusterId=${encodeURIComponent(cluster)}`);
            const session = await sessionResponse.json().catch(() => ({}));
            if (!sessionResponse.ok) throw new Error(session.detail || 'Unable to open the selected cluster session');
            const clusterSessionId = session.sessionId || session.session_id;
            if (!clusterSessionId) throw new Error('The selected cluster did not return an active session');
            const response = await fetch('/api/v1/deployments/standard-vllm-runs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: selected.repository,
                    deployment_name: deployName,
                    cluster_session_id: clusterSessionId,
                    replicas,
                    tensor_parallel_size: plan.tensorParallelism,
                    storage_type: storageType,
                    max_model_len: vllm.maxModelLen,
                    gpu_memory_utilization: vllm.gpuMemoryUtilization,
                    max_num_seqs: vllm.maxNumSeqs,
                    max_num_batched_tokens: vllm.maxNumBatchedTokens,
                    enable_prefix_caching: vllm.enablePrefixCaching,
                    enforce_eager: vllm.enforceEager,
                    use_cluster_proxy: useClusterProxy,
                    http_proxy: proxy.httpProxy,
                    https_proxy: proxy.httpsProxy,
                    no_proxy: proxy.noProxy,
                }),
            });
            const payload = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(payload.detail || 'Unable to create deployment');
            onNavigate('optimization-deployments');
        } catch (failure) {
            setError(failure.message || 'Unable to create deployment');
        } finally {
            setSubmitting(false);
        }
    };

    if (!selected) {
        return (
            <ModulePage contentClassName="flex flex-col gap-5">
                <ModuleHeader icon={Database} title="Model Market" />
                <div className="flex items-center justify-between gap-4">
                    <div><h1 className="text-xl font-semibold text-white">Select a model</h1><p className="mt-1 text-sm text-slate-400">Popular open models across language, vision, image, speech, retrieval, and diffusion.</p></div>
                    <span className="text-xs text-slate-500">{visibleModels.length} models</span>
                </div>
                <div className="flex flex-wrap gap-2" role="tablist" aria-label="Model categories">{CATEGORIES.map((item) => <button key={item} type="button" role="tab" aria-selected={category === item} onClick={() => setCategory(item)} className={`rounded-md border px-3 py-1.5 text-xs ${category === item ? 'border-cyan-400 bg-cyan-400/10 text-cyan-200' : 'border-slate-700 text-slate-400 hover:border-slate-500'}`}>{item}</button>)}</div>
                <section className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                    {visibleModels.map((model) => <ModelCard key={model.id} model={model} onSelect={chooseModel} />)}
                </section>
            </ModulePage>
        );
    }

    return (
        <ModulePage contentClassName="flex flex-col gap-5">
            <ModuleHeader icon={Rocket} title="One-click deployment" actions={<Button variant="secondary" onClick={() => setSelected(null)}><ArrowLeft size={15} aria-hidden="true" />Model Market</Button>} />
            <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_320px]">
                <form className="rounded-lg border border-slate-800 bg-slate-900/70 p-6" onSubmit={(event) => { event.preventDefault(); submit(); }}>
                    <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-5"><div><p className="text-xs uppercase text-cyan-300">{selected.family}</p><h1 className="mt-1 text-xl font-semibold text-white">{selected.name}</h1></div><span className="text-sm text-slate-400">{selected.sizeGiB} GiB</span></div>
                    <div className="mt-6 grid gap-5 md:grid-cols-2">
                        <label className="text-sm text-slate-300">Deployment name<Input className="mt-2" value={deployName} onChange={(event) => setDeployName(event.target.value)} required /></label>
                        <label className="text-sm text-slate-300">Cluster<select className="mt-2 h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-200" value={cluster} onChange={(event) => setCluster(event.target.value)} required><option value="">Select cluster</option>{clusters.map((item) => <option key={item.id} value={item.id} disabled={!item.ready}>{item.name}{item.ready ? '' : ' (not ready)'}</option>)}</select></label>
                        <label className="text-sm text-slate-300">Replicas<input className="mt-2 h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-200" type="number" min="1" max="32" value={replicas} onChange={(event) => setReplicas(Number(event.target.value))} /></label>
                        <label className="text-sm text-slate-300">Storage<select className="mt-2 h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-200" value={storageType} onChange={(event) => setStorageType(event.target.value)}><option value="local-cache">Model cache ($HOME/.cache)</option><option value="pvc" disabled>PVC (coming soon)</option></select><p className="mt-2 text-xs text-slate-500">The Standard deployment mounts the local model cache.</p></label>
                    </div>
                    {!selected.vllmSupported && <p role="alert" className="mt-5 text-sm text-amber-300">{selected.type} requires the {selected.runtime} runtime. Raw vLLM Standard deployment is unavailable until this provider is added.</p>}
                    {topologyError && <p role="alert" className="mt-5 text-sm text-amber-300">{topologyError} Modify replicas before creating this deployment.</p>}
                    <fieldset className="mt-6"><legend className="text-sm text-slate-300">Mode</legend><div className="mt-2 grid gap-2 md:grid-cols-3">{[['standard', 'Standard', 'Raw vLLM baseline'], ['advanced', 'Advanced', 'Evaluate configuration'], ['agentic', 'Agentic', 'SLA-driven planning']].map(([value, label, description]) => <button key={value} type="button" disabled={value === 'agentic'} onClick={() => setMode(value)} className={`rounded-lg border p-3 text-left disabled:cursor-not-allowed disabled:opacity-45 ${mode === value ? 'border-cyan-400 bg-cyan-400/10' : 'border-slate-700 bg-slate-950'}`}><span className="block text-sm font-medium text-white">{label}</span><span className="mt-1 block text-xs text-slate-500">{value === 'agentic' ? 'Coming soon' : description}</span></button>)}</div></fieldset>
                    {error && <p role="alert" className="mt-5 text-sm text-rose-300">{error}</p>}
                    <div className="mt-7 flex justify-end"><Button type="submit" disabled={!cluster || !deployName || submitting || topologyError || (mode === 'standard' && !selected.vllmSupported)}><Rocket size={16} aria-hidden="true" />{submitting ? 'Creating deployment...' : mode === 'advanced' ? 'Continue to evaluation' : 'Create deployment'}</Button></div>
                </form>
                <aside className="rounded-lg border border-slate-800 bg-slate-900/70 p-5"><div className="flex items-center gap-2 text-sm font-medium text-white"><Cpu size={17} className="text-cyan-300" />Standard vLLM plan</div><dl className="mt-5 space-y-3 text-sm"><div className="flex justify-between gap-3"><dt className="text-slate-500">Recommended replicas</dt><dd className="text-slate-200">{plan.replicas}</dd></div><div className="flex justify-between gap-3"><dt className="text-slate-500">Tensor parallelism</dt><dd className="text-slate-200">TP {plan.tensorParallelism}</dd></div><div className="flex justify-between gap-3"><dt className="text-slate-500">CPU offload</dt><dd className="text-slate-200">{plan.cpuOffload ? 'Recommended' : 'Not required'}</dd></div>{plan.availableGpus > 0 && <div className="flex justify-between gap-3"><dt className="text-slate-500">Available GPU / VRAM</dt><dd className="text-right text-slate-200">{plan.availableGpus} / {plan.vramPerGpuGiB.toFixed(0)} GiB</dd></div>}</dl><section className="mt-5 border-t border-slate-800 pt-4"><button type="button" onClick={() => setVllmParametersOpen((open) => !open)} className="flex w-full items-center justify-between text-sm font-medium text-white"><span>vLLM parameters</span><ChevronDown size={16} className={`transition ${vllmParametersOpen ? 'rotate-180' : ''}`} /></button>{vllmParametersOpen && <div className="mt-3 grid gap-3"><label className="text-xs text-slate-400">GPU memory utilization<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" type="number" min="0.5" max="0.98" step="0.01" value={vllm.gpuMemoryUtilization} onChange={(event) => setVllm((current) => ({ ...current, gpuMemoryUtilization: Number(event.target.value) }))} /></label><label className="text-xs text-slate-400">Max model length<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" type="number" min="256" max="131072" step="256" value={vllm.maxModelLen ?? plan.maxModelLen} onChange={(event) => setVllm((current) => ({ ...current, maxModelLen: Number(event.target.value) }))} /></label><label className="text-xs text-slate-400">Max number of sequences<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" type="number" min="1" max="4096" value={vllm.maxNumSeqs} onChange={(event) => setVllm((current) => ({ ...current, maxNumSeqs: Number(event.target.value) }))} /></label><label className="text-xs text-slate-400">Max batched tokens<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" type="number" min="256" max="131072" step="256" value={vllm.maxNumBatchedTokens} onChange={(event) => setVllm((current) => ({ ...current, maxNumBatchedTokens: Number(event.target.value) }))} /></label><label className="flex items-center justify-between gap-3 text-xs text-slate-300"><span>Prefix caching</span><input className="h-4 w-4 accent-cyan-400" type="checkbox" checked={vllm.enablePrefixCaching} onChange={(event) => setVllm((current) => ({ ...current, enablePrefixCaching: event.target.checked }))} /></label><label className="flex items-center justify-between gap-3 text-xs text-slate-300"><span>Enforce eager execution</span><input className="h-4 w-4 accent-cyan-400" type="checkbox" checked={vllm.enforceEager} onChange={(event) => setVllm((current) => ({ ...current, enforceEager: event.target.checked }))} /></label></div>}</section><section className="mt-5 border-t border-slate-800 pt-4"><button type="button" onClick={() => setEnvironmentOpen((open) => !open)} className="flex w-full items-center justify-between text-sm font-medium text-white"><span>Deployment environment</span><ChevronDown size={16} className={`transition ${environmentOpen ? 'rotate-180' : ''}`} /></button>{environmentOpen && <div className="mt-3 grid gap-3"><label className="flex items-center justify-between gap-3 text-xs text-slate-300"><span>Use cluster proxy</span><input className="h-4 w-4 accent-cyan-400" type="checkbox" checked={useClusterProxy} onChange={(event) => setUseClusterProxy(event.target.checked)} /></label>{useClusterProxy && <><label className="text-xs text-slate-400">HTTP proxy<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" placeholder="Inherited from backend" value={proxy.httpProxy} onChange={(event) => setProxy((current) => ({ ...current, httpProxy: event.target.value }))} /></label><label className="text-xs text-slate-400">HTTPS proxy<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" placeholder="Inherited from backend" value={proxy.httpsProxy} onChange={(event) => setProxy((current) => ({ ...current, httpsProxy: event.target.value }))} /></label><label className="text-xs text-slate-400">NO_PROXY<input className="mt-1 h-9 w-full rounded-lg border border-slate-700 bg-slate-950 px-2 text-sm text-slate-200" placeholder="Inherited with cluster defaults" value={proxy.noProxy} onChange={(event) => setProxy((current) => ({ ...current, noProxy: event.target.value }))} /></label></>}</div>}</section><p className="mt-5 border-t border-slate-800 pt-4 text-xs leading-5 text-slate-500">Recommendations use available GPU count and VRAM. The standard flow creates a raw vLLM baseline.</p><div className="mt-4 flex items-center gap-2 text-xs text-emerald-300"><CheckCircle2 size={14} aria-hidden="true" />vLLM baseline</div></aside>
            </div>
        </ModulePage>
    );
}