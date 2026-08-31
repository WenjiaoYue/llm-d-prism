// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
//
// Configuration resource page (GPUStack-style). Produce a deployable
// configuration from an llm-d guide template (primary) or an AIC prediction
// (optional recommendation), then publish an immutable artifact for Evaluate.

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, FileCode, Loader2, Send, WandSparkles } from 'lucide-react';
import { loadGuideCatalog, planGuideDeployment } from './OptimizationWorkspace/guidePlanningBackend';
import { checkAicSupport, searchAicCandidates } from './OptimizationWorkspace/candidateBackend';
import { loadClusterOverview, loadClusters, loadModelSecrets, selectCluster } from './OptimizationWorkspace/clusterBackend';
import { loadConfigurationCapabilities, renderConfiguration, saveConfiguration } from './OptimizationWorkspace/configurationBackend';

const PREFILL_KEY = 'prism_evaluate_prefill_workloads';
const ARTIFACT_KEY = 'prism_evaluate_configuration_artifact';
const INTENT_KEY = 'prism_evaluate_pending_intent';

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

function sendWorkloadsToEvaluate(workloads, artifact, onNavigate) {
    sessionStorage.setItem(PREFILL_KEY, JSON.stringify(workloads));
    sessionStorage.setItem(ARTIFACT_KEY, JSON.stringify(artifact));
    sessionStorage.removeItem(INTENT_KEY);
    onNavigate('optimization-evaluate');
}

function persistClusterSession(cluster) {
    if (!cluster) {
        sessionStorage.removeItem('prism_cluster_session_id');
        sessionStorage.removeItem('prism_cluster_server_id');
        sessionStorage.removeItem('prism_cluster_connection');
        return;
    }
    sessionStorage.setItem('prism_cluster_session_id', cluster.sessionId);
    sessionStorage.setItem('prism_cluster_server_id', cluster.serverId);
    sessionStorage.setItem('prism_cluster_connection', JSON.stringify(cluster));
}

async function resolveClusterSession(clusterId) {
    const payload = await selectCluster(clusterId);
    if (!payload?.sessionId || !payload?.cluster?.id) {
        throw new Error('Cluster API did not return an active session');
    }
    const cluster = {
        sessionId: payload.sessionId,
        serverId: payload.cluster.id,
        name: payload.cluster.name || payload.cluster.id,
        transport: 'managed-kubeconfig',
    };
    return cluster;
}

export default function OptimizationConfiguration({ onNavigate }) {
    const [clusters, setClusters] = useState([]);
    const [clustersLoading, setClustersLoading] = useState(true);
    const [clusterSessionLoading, setClusterSessionLoading] = useState(false);
    const [clusterError, setClusterError] = useState('');
    const [clusterReloadToken, setClusterReloadToken] = useState(0);
    const [selectedClusterId, setSelectedClusterId] = useState(
        () => sessionStorage.getItem('prism_cluster_server_id') || '',
    );
    const [connectedCluster, setConnectedCluster] = useState(null);
    const [clusterHardware, setClusterHardware] = useState(null);
    const [clusterHardwareLoading, setClusterHardwareLoading] = useState(false);

    // Shared model context.
    const [model, setModel] = useState('Qwen/Qwen3-0.6B');

    // Guide-based state.
    const [catalog, setCatalog] = useState(null);
    const [catalogLoading, setCatalogLoading] = useState(true);
    const [catalogError, setCatalogError] = useState('');
    const [selection, setSelection] = useState({ guide: '', accelerator: '', modelServer: '' });
    const [guideSourceMode, setGuideSourceMode] = useState('official');
    const [localGuidePath, setLocalGuidePath] = useState('');
    const [remoteGuideRepository, setRemoteGuideRepository] = useState('llm-d/llm-d');
    const [remoteGuideRef, setRemoteGuideRef] = useState('main');
    const [remoteGuidePath, setRemoteGuidePath] = useState('');
    const [replicas, setReplicas] = useState(1);
    const [tensorParallelSize, setTensorParallelSize] = useState(1);
    const [prefillReplicas, setPrefillReplicas] = useState(1);
    const [prefillTensorParallelSize, setPrefillTensorParallelSize] = useState(1);
    const [imageMode, setImageMode] = useState('use-upstream-image');
    const [image, setImage] = useState('ghcr.io/llm-d/llm-d-xpu:v0.8.0');
    const [buildSourceUrl, setBuildSourceUrl] = useState('');
    const [modelSecretMode, setModelSecretMode] = useState('existing-secret');
    const [modelSecrets, setModelSecrets] = useState([]);
    const [modelSecretRef, setModelSecretRef] = useState('');
    const [hostModelTokenAvailable, setHostModelTokenAvailable] = useState(false);
    const [modelSecretsLoading, setModelSecretsLoading] = useState(false);
    const [modelSecretsError, setModelSecretsError] = useState('');
    const [planning, setPlanning] = useState(false);
    const [planResult, setPlanResult] = useState(null);
    const [planError, setPlanError] = useState('');

    // AIC state.
    const [aicSystem] = useState('b60');
    const [aicBackend] = useState('vllm');
    const [aicLoading, setAicLoading] = useState(false);
    const [aicError, setAicError] = useState('');
    const [aicCandidates, setAicCandidates] = useState(null);
    const [pdRecommendation, setPdRecommendation] = useState(false);
    const [publishing, setPublishing] = useState(false);
    const [publishError, setPublishError] = useState('');
    const [pendingIntent] = useState(() => {
        try {
            return JSON.parse(sessionStorage.getItem(INTENT_KEY) || 'null');
        } catch {
            return null;
        }
    });
    const [preserveDeployment, setPreserveDeployment] = useState(
        () => pendingIntent?.preserve_deployment === true,
    );

    useEffect(() => {
        let active = true;
        setClustersLoading(true);
        loadClusters()
            .then((payload) => {
                if (!active) return;
                const items = Array.isArray(payload?.items) ? payload.items : [];
                setClusters(items);
                setSelectedClusterId((current) => {
                    if (items.some((cluster) => cluster.id === current && cluster.ready)) return current;
                    return items.find((cluster) => cluster.ready)?.id || '';
                });
                setClusterError('');
            })
            .catch((error) => {
                if (!active) return;
                setClusters([]);
                setSelectedClusterId('');
                setConnectedCluster(null);
                persistClusterSession(null);
                setClusterError(error.message || 'Could not load created clusters');
            })
            .finally(() => active && setClustersLoading(false));
        return () => { active = false; };
    }, [clusterReloadToken]);

    useEffect(() => {
        if (!selectedClusterId) {
            setConnectedCluster(null);
            setClusterHardware(null);
            setModelSecrets([]);
            setModelSecretRef('');
            persistClusterSession(null);
            return undefined;
        }
        let active = true;
        setConnectedCluster(null);
        setClusterHardware(null);
        setClusterSessionLoading(true);
        setClusterHardwareLoading(true);
        setModelSecretsLoading(true);
        setClusterError('');
        setModelSecretsError('');
        Promise.all([resolveClusterSession(selectedClusterId), loadClusterOverview(selectedClusterId), loadModelSecrets(selectedClusterId)])
            .then(([cluster, overview, credentials]) => {
                if (!active) return;
                persistClusterSession(cluster);
                setConnectedCluster(cluster);
                setClusterHardware(overview?.kubernetes?.hardware || null);
                const secrets = Array.isArray(credentials?.items) ? credentials.items : [];
                setModelSecrets(secrets);
                setHostModelTokenAvailable(Boolean(credentials?.hostManagedAvailable));
                setModelSecretRef((current) => {
                    if (secrets.some((item) => `${item.namespace}/${item.name}` === current)) return current;
                    return secrets[0] ? `${secrets[0].namespace}/${secrets[0].name}` : '';
                });
                setModelSecretMode((current) => secrets.length ? 'existing-secret' : current);
            })
            .catch((error) => {
                if (!active) return;
                persistClusterSession(null);
                setClusterError(error.message || 'Could not activate the selected cluster');
                setModelSecretsError(error.message || 'Could not discover model credentials');
            })
            .finally(() => {
                if (!active) return;
                setClusterSessionLoading(false);
                setClusterHardwareLoading(false);
                setModelSecretsLoading(false);
            });
        return () => { active = false; };
    }, [selectedClusterId]);

    useEffect(() => {
        const requested = pendingIntent?.workloads?.[0];
        if (!requested) return;
        setModel(requested.model || 'Qwen/Qwen3-0.6B');
        setReplicas(requested.decode_replicas || requested.replicas || 1);
        setTensorParallelSize(requested.decode_tensor_parallel_size || requested.tensor_parallel_size || 1);
        setImageMode(pendingIntent?.runtime?.image_mode || 'use-upstream-image');
        setImage((current) => pendingIntent?.runtime?.image || pendingIntent?.runtime?.build_image_name || current);
        setBuildSourceUrl(pendingIntent?.runtime?.build_source_url || '');
    }, [pendingIntent]);

    useEffect(() => {
        let active = true;
        setCatalogLoading(true);
        Promise.all([loadGuideCatalog(), loadConfigurationCapabilities()])
            .then(([payload, capabilityPayload]) => {
                if (!active) return;
                const supported = new Map((capabilityPayload.providers || []).map((item) => [item.id, item]));
                const annotated = {
                    ...payload,
                    guides: (payload.guides || []).map((guide) => ({
                        ...guide,
                        deploymentCapability: supported.get(guide.id) || null,
                    })),
                };
                setCatalog(annotated);
                const requestedGuide = pendingIntent?.workloads?.[0]?.guide;
                const guide = annotated.guides.find((item) => item.id === requestedGuide && item.deploymentCapability)
                    || annotated.guides.find((item) => item.deploymentCapability);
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
    }, [pendingIntent]);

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
        () => Boolean(connectedCluster?.sessionId && selection.guide && selection.accelerator && selection.modelServer && model.trim())
            && (guideSourceMode === 'official'
                || (guideSourceMode === 'local' && localGuidePath.trim())
                || (guideSourceMode === 'remote' && remoteGuideRepository.trim() && remoteGuideRef.trim() && remoteGuidePath.trim()))
            && Number.isInteger(Number(replicas)) && Number(replicas) >= 1
            && Number.isInteger(Number(tensorParallelSize)) && Number(tensorParallelSize) >= 1
            && (selection.guide !== 'pd-disaggregation' || (
                Number.isInteger(Number(prefillReplicas)) && Number(prefillReplicas) >= 1
                && Number.isInteger(Number(prefillTensorParallelSize)) && Number(prefillTensorParallelSize) >= 1
            )),
        [connectedCluster, selection, model, guideSourceMode, localGuidePath, remoteGuideRepository, remoteGuideRef, remoteGuidePath, replicas, tensorParallelSize, prefillReplicas, prefillTensorParallelSize],
    );

    const requireSelectedCluster = async () => {
        if (!selectedClusterId) throw new Error('Select an available cluster before generating a configuration');
        try {
            const current = await resolveClusterSession(selectedClusterId);
            persistClusterSession(current);
            setConnectedCluster(current);
            return current;
        } catch (error) {
            setConnectedCluster(null);
            throw error;
        }
    };

    const generate = async () => {
        setPlanning(true);
        setPlanError('');
        setPlanResult(null);
        try {
            const current = await requireSelectedCluster();
            const result = await planGuideDeployment({
                ...selection,
                source: guideSourceMode === 'local'
                    ? { mode: 'local', path: localGuidePath.trim() }
                    : guideSourceMode === 'remote'
                        ? { mode: 'remote', repository: remoteGuideRepository.trim(), ref: remoteGuideRef.trim(), path: remoteGuidePath.trim() }
                        : { mode: 'official' },
                model: model.trim(),
                replicas: Number(replicas),
                tensorParallelSize: Number(tensorParallelSize),
                prefillReplicas: Number(prefillReplicas),
                prefillTensorParallelSize: Number(prefillTensorParallelSize),
                decodeReplicas: Number(replicas),
                decodeTensorParallelSize: Number(tensorParallelSize),
                clusterSessionId: current.sessionId,
                environment: { mode: 'current', kubernetesMode: 'required' },
            });
            setPlanResult(result);
        } catch (error) {
            setPlanError(error.message || 'Guide planning failed');
        } finally {
            setPlanning(false);
        }
    };

    const publishWorkload = async (workload, sourceName) => {
        setPublishing(true);
        setPublishError('');
        try {
            if (!planResult?.plannedDeployment?.content || planResult.source?.guide !== workload.guide) {
                throw new Error('Generate and validate the official Guide YAML before publishing');
            }
            if (modelSecretMode === 'existing-secret' && !modelSecretRef) {
                throw new Error('No usable Kubernetes model credential is selected');
            }
            const [modelSecretNamespace, ...modelSecretNameParts] = modelSecretRef.split('/');
            const modelSecretName = modelSecretNameParts.join('/');
            const isPd = workload.guide === 'pd-disaggregation';
            const targetCluster = await requireSelectedCluster();
            const candidateConfig = {
                schema_version: '1.0',
                type: isPd ? 'pd' : 'baseline',
                candidate_source: { name: sourceName },
                target: { model: workload.model, cluster_id: targetCluster.serverId, cluster_name: targetCluster.name },
                serving: { replicas: workload.replicas, tensor_parallel_size: workload.tensor_parallel_size },
                prefill: isPd ? { replicas: workload.prefill_replicas, tensor_parallel_size: workload.prefill_tensor_parallel_size } : null,
                decode: { replicas: workload.decode_replicas || workload.replicas, tensor_parallel_size: workload.decode_tensor_parallel_size || workload.tensor_parallel_size },
                runtime: {
                    image,
                    imageMode,
                    buildSourceUrl,
                    mountPath: workload.mount_path || '',
                },
            };
            const rendered = await renderConfiguration(candidateConfig, {
                guide_ref: workload.guide,
                template_ref: planResult?.source?.files?.[0],
                guide_source: planResult?.source,
                rendered_manifest: planResult?.plannedDeployment?.content,
                cluster_ref: {
                    id: targetCluster.serverId,
                    name: targetCluster.name,
                    session_id: targetCluster.sessionId,
                    connection: targetCluster.transport,
                },
                deployment: planResult.deployment,
                modelSecret: {
                    mode: modelSecretMode,
                    ...(modelSecretMode === 'existing-secret' ? {
                        sourceNamespace: modelSecretNamespace,
                        sourceName: modelSecretName,
                    } : {}),
                },
            });
            const saved = await saveConfiguration(
                rendered.deployable_configuration,
                `${slug(workload.guide)}-${Date.now().toString(36)}.yaml`,
            );
            sendWorkloadsToEvaluate([{
                id: workload.id,
                configuration_artifact_id: saved.artifact.artifact_id,
                include_baseline: false,
                preserve_deployment: preserveDeployment,
                benchmark: workload.benchmark,
            }], saved.artifact, onNavigate);
        } catch (error) {
            setPublishError(error.message || 'Could not publish configuration');
        } finally {
            setPublishing(false);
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
            prefill_replicas: isPd ? Number(prefillReplicas) : null,
            prefill_tensor_parallel_size: isPd ? Number(prefillTensorParallelSize) : null,
            decode_replicas: isPd ? reps : null,
            decode_tensor_parallel_size: isPd ? tp : null,
            include_baseline: true,
            custom_parameters: [],
            benchmark: defaultBenchmark(),
        };
        publishWorkload(workload, 'manual');
    };

    const runAic = async (pdOnly = false) => {
        const availableGpus = Number(clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? 0);
        if (!connectedCluster || clusterHardwareLoading) {
            setAicError('Wait for the selected cluster capacity check to finish.');
            return;
        }
        if (availableGpus < 1) {
            setAicError('The selected cluster has no available XPU cards for a new topology.');
            return;
        }
        setAicLoading(true);
        setAicError('');
        setAicCandidates(null);
        const workload = { model: model.trim() };
        const searchConfig = {
            aicSystemName: aicSystem.trim(),
            aicBackendName: aicBackend,
            aicDatabaseMode: 'SILICON',
            totalGpus: availableGpus,
        };
        try {
            await checkAicSupport(workload, searchConfig);
            const candidates = await searchAicCandidates(workload, ['aic'], searchConfig, null);
            setAicCandidates(pdOnly || pdRecommendation || selection.guide === 'pd-disaggregation'
                ? candidates.filter((candidate) => candidate.topologyMode === 'disagg')
                : candidates);
        } catch (error) {
            setAicError(error.message || 'AIC prediction failed');
        } finally {
            setAicLoading(false);
        }
    };

    const applyAicCandidate = (candidate) => {
        const isPd = candidate.topologyMode === 'disagg' || Boolean(candidate.prefillTp || candidate.prefillReplicas);
        const guideId = isPd ? 'pd-disaggregation' : 'optimized-baseline';
        const guide = guides.find((item) => item.id === guideId && item.deploymentCapability);
        const preferredAccelerator = /bmg|max_|xpu|b60|pvc/i.test(aicSystem) ? 'xpu' : 'gpu';
        const accelerator = guide?.accelerators?.find((item) => item.id === preferredAccelerator) || guide?.accelerators?.[0];
        const modelServer = accelerator?.modelServers?.find((item) => item.id === aicBackend) || accelerator?.modelServers?.[0];
        if (!guide || !accelerator || !modelServer) {
            setAicError(`No deployable official ${guideId} Guide matches ${preferredAccelerator}/${aicBackend}`);
            return;
        }
        setSelection({ guide: guide.id, accelerator: accelerator.id, modelServer: modelServer.id });
        setPrefillReplicas(isPd ? candidate.prefillReplicas || 1 : 1);
        setPrefillTensorParallelSize(isPd ? candidate.prefillTp || 1 : 1);
        setReplicas(candidate.decodeReplicas || 1);
        setTensorParallelSize(candidate.decodeTp || 1);
        setAicCandidates(null);
        setPlanResult(null);
        setPlanError(null);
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

            {pendingIntent && (
                <div className="flex items-center justify-between gap-3 border border-cyan-500/30 bg-cyan-500/10 p-3 text-sm text-cyan-100">
                    <span>Complete a deployment configuration to resume “{pendingIntent.name || 'Evaluation'}”.</span>
                    <button type="button" onClick={() => { sessionStorage.removeItem(INTENT_KEY); onNavigate('optimization-evaluate'); }} className="text-xs underline">
                        Cancel and return
                    </button>
                </div>
            )}

            {publishError && (
                <div className="flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                    <AlertTriangle className="h-4 w-4" /> {publishError}
                </div>
            )}

            <section className="border border-slate-800 bg-slate-950/40 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h2 className="text-sm font-semibold">Target cluster</h2>
                        <p className="mt-1 text-[11px] text-slate-500">Created clusters are loaded from the Cluster API. Selecting one activates its deployment session.</p>
                    </div>
                    <div className="flex gap-2">
                        <button type="button" onClick={() => setClusterReloadToken((value) => value + 1)} disabled={clustersLoading} className="border border-slate-700 px-3 py-1.5 text-xs text-slate-300 disabled:opacity-50">Refresh</button>
                        <button type="button" onClick={() => onNavigate('optimization-cluster')} className="border border-slate-700 px-3 py-1.5 text-xs text-slate-300">Manage clusters</button>
                    </div>
                </div>
                {clustersLoading ? (
                    <div className="mt-3 flex items-center gap-2 border border-slate-800 p-3 text-xs text-slate-400">
                        <Loader2 className="h-4 w-4 animate-spin" /> Loading created clusters…
                    </div>
                ) : (
                    <label className="mt-3 block">
                        <span className={labelClass}>Created cluster</span>
                        <select
                            className={inputClass}
                            value={selectedClusterId}
                            onChange={(event) => {
                                setSelectedClusterId(event.target.value);
                                setPlanResult(null);
                                setPlanError('');
                            }}
                        >
                            <option value="">Select a ready cluster</option>
                            {clusters.map((cluster) => (
                                <option key={cluster.id} value={cluster.id} disabled={!cluster.ready}>
                                    {cluster.name} ({cluster.id}){cluster.ready ? '' : ' — unavailable'}
                                </option>
                            ))}
                        </select>
                    </label>
                )}
                {clusterError && (
                    <div className="mt-3 border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{clusterError}</div>
                )}
                {!clustersLoading && !clusterError && clusters.length === 0 && (
                    <div className="mt-3 border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">No created clusters are available. Create one in Cluster overview first.</div>
                )}
                {clusterSessionLoading && (
                    <div className="mt-3 flex items-center gap-2 border border-cyan-500/20 bg-cyan-500/5 p-3 text-xs text-cyan-200">
                        <Loader2 className="h-4 w-4 animate-spin" /> Activating cluster session…
                    </div>
                )}
                {connectedCluster && !clusterSessionLoading && (
                    <div className="mt-3 border border-emerald-500/30 bg-emerald-500/10 p-3">
                        <p className="text-xs font-semibold text-emerald-200">{connectedCluster.name} ready</p>
                        <p className="mt-1 font-mono text-[10px] text-emerald-300/80">{connectedCluster.serverId} · session {connectedCluster.sessionId}</p>
                    </div>
                )}
            </section>

            <div className="grid gap-3 border border-slate-800 bg-slate-950/40 p-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                    <span className={labelClass}>Model</span>
                    <input className={inputClass} value={model} placeholder="Organization/model-name"
                        onChange={(event) => setModel(event.target.value)} />
                </div>
                <div>
                    <span className={labelClass}>Image mode</span>
                    <select className={inputClass} value={imageMode} onChange={(event) => setImageMode(event.target.value)}>
                        <option value="use-upstream-image">Use image</option>
                        <option value="build-from-source">Build source</option>
                    </select>
                </div>
                <div>
                    <span className={labelClass}>{imageMode === 'build-from-source' ? 'Build image name' : 'Runtime image'}</span>
                    <input className={inputClass} value={image} onChange={(event) => setImage(event.target.value)} />
                </div>
                {imageMode === 'build-from-source' && <div className="sm:col-span-2">
                    <span className={labelClass}>Build source URL</span>
                    <input className={inputClass} value={buildSourceUrl} onChange={(event) => setBuildSourceUrl(event.target.value)} />
                </div>}
                <div>
                    <span className={labelClass}>Model credential source</span>
                    <select className={inputClass} value={modelSecretMode} onChange={(event) => setModelSecretMode(event.target.value)}>
                        <option value="existing-secret" disabled={!modelSecrets.length}>Use a credential already in this cluster</option>
                        <option value="host" disabled={!hostModelTokenAvailable}>Use the Prism host credential</option>
                    </select>
                    <p className="mt-1 text-[10px] text-slate-500">Used only to let model servers download restricted Hugging Face models.</p>
                </div>
                {modelSecretMode === 'existing-secret' && <div className="sm:col-span-2">
                    <span className={labelClass}>Available cluster credential</span>
                    <select className={inputClass} value={modelSecretRef} disabled={modelSecretsLoading || !modelSecrets.length} onChange={(event) => setModelSecretRef(event.target.value)}>
                        {modelSecrets.map((item) => <option key={`${item.namespace}/${item.name}`} value={`${item.namespace}/${item.name}`}>{item.namespace} / {item.name}</option>)}
                    </select>
                    <p className="mt-1 text-[10px] text-slate-500">Prism discovered these credentials automatically. Secret values remain inside Kubernetes.</p>
                </div>}
                {modelSecretsLoading && <p className="self-end text-[10px] text-slate-500">Discovering credentials…</p>}
                {modelSecretsError && <p className="self-end text-[10px] text-red-300">{modelSecretsError}</p>}
                {!modelSecretsLoading && !modelSecrets.length && !hostModelTokenAvailable && <p className="sm:col-span-2 text-[10px] text-amber-300">No model credential was found. Ask a cluster administrator to create a Secret containing an HF_TOKEN key.</p>}
            </div>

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
                                        {guides.map((guide) => <option key={guide.id} value={guide.id} disabled={!guide.deploymentCapability}>{guide.label || guide.id}{guide.deploymentCapability ? '' : ' (not deployable)'}</option>)}
                                    </select>
                                    {selectedGuide && !selectedGuide.deploymentCapability && <p className="mt-1 text-[10px] text-amber-300">No end-to-end Deploy provider is registered.</p>}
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
                        <div className="mt-3 grid gap-3 md:grid-cols-3">
                            <div>
                                <span className={labelClass}>Reference source</span>
                                <select className={inputClass} value={guideSourceMode} onChange={(event) => { setGuideSourceMode(event.target.value); setPlanResult(null); }}>
                                    <option value="official">Official llm-d repository</option>
                                    <option value="remote">Remote GitHub repository</option>
                                    <option value="local">Local YAML / Kustomize path</option>
                                </select>
                            </div>
                            {guideSourceMode === 'local' && <div className="md:col-span-2">
                                <span className={labelClass}>Local YAML or Kustomize path</span>
                                <input className={inputClass} value={localGuidePath} placeholder="/path/to/llm-d/guides/.../kustomization.yaml"
                                    onChange={(event) => { setLocalGuidePath(event.target.value); setPlanResult(null); }} />
                                <p className="mt-1 text-[10px] text-slate-500">The server only accepts paths under configured allowlisted roots.</p>
                            </div>}
                            {guideSourceMode === 'remote' && <>
                                <div>
                                    <span className={labelClass}>GitHub repository</span>
                                    <input className={inputClass} value={remoteGuideRepository} placeholder="owner/repository"
                                        onChange={(event) => { setRemoteGuideRepository(event.target.value); setPlanResult(null); }} />
                                </div>
                                <div>
                                    <span className={labelClass}>Branch / tag / commit</span>
                                    <input className={inputClass} value={remoteGuideRef} placeholder="main"
                                        onChange={(event) => { setRemoteGuideRef(event.target.value); setPlanResult(null); }} />
                                </div>
                                <div className="md:col-span-3">
                                    <span className={labelClass}>YAML or Kustomization path in repository</span>
                                    <input className={inputClass} value={remoteGuidePath} placeholder="guides/optimized-baseline/modelserver/xpu/vllm/kustomization.yaml"
                                        onChange={(event) => { setRemoteGuidePath(event.target.value); setPlanResult(null); }} />
                                </div>
                            </>}
                        </div>
                        <div className="mt-3 grid gap-3 md:grid-cols-2">
                            {selection.guide === 'pd-disaggregation' && <><div>
                                <span className={labelClass}>Prefill replicas</span>
                                <input type="number" min="1" className={inputClass} value={prefillReplicas} onChange={(event) => setPrefillReplicas(event.target.value)} />
                            </div>
                            <div>
                                <span className={labelClass}>Prefill tensor parallel size</span>
                                <input type="number" min="1" className={inputClass} value={prefillTensorParallelSize} onChange={(event) => setPrefillTensorParallelSize(event.target.value)} />
                            </div></>}
                            <div>
                                <span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode replicas' : 'Replicas'}</span>
                                <input type="number" min="1" className={inputClass} value={replicas} onChange={(event) => setReplicas(event.target.value)} />
                            </div>
                            <div>
                                <span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode tensor parallel size' : 'Tensor parallel size'}</span>
                                <input type="number" min="1" className={inputClass} value={tensorParallelSize} onChange={(event) => setTensorParallelSize(event.target.value)} />
                            </div>
                        </div>
                        {selection.guide === 'pd-disaggregation' && <div className="mt-4 border border-violet-500/30 bg-violet-500/5 p-3">
                            <div className="flex items-center justify-between gap-3"><div><p className="text-xs text-violet-200">AIC P/D recommendation</p><p className="mt-1 text-[10px] text-slate-500">AIC constrains the topology to the XPU cards allowed for this Prism instance.</p><p className="mt-1 text-[10px] text-violet-300">{clusterHardwareLoading ? 'Checking cluster XPU capacity…' : clusterHardware ? `${clusterHardware.usableGpuCount ?? clusterHardware.availableGpuCount} available to Prism · ${clusterHardware.configuredGpuLimit ?? clusterHardware.gpuCount} configured · ${clusterHardware.gpuCount} physical total` : 'Select a ready cluster to check XPU capacity.'}</p></div><button type="button" disabled={aicLoading || clusterHardwareLoading || !connectedCluster || Number(clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? 0) < 1 || !model.trim()} onClick={() => { setPdRecommendation(true); runAic(true); }} className="inline-flex items-center gap-2 border border-violet-500 px-3 py-2 text-xs text-violet-200 disabled:opacity-40">{aicLoading || clusterHardwareLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <WandSparkles className="h-4 w-4" />}Use AIC for PD</button></div>
                            {aicError && <div className="mt-3 border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">{aicError}</div>}
                            {aicCandidates && <div className="mt-3 space-y-2">
                                {aicCandidates.length === 0 && <p className="text-xs text-slate-500">AIC returned no deployable P/D candidates.</p>}
                                {aicCandidates.map((candidate) => <div key={candidate.id} className="flex flex-wrap items-center gap-3 border border-slate-800 bg-slate-950/60 p-3 text-xs">
                                    <span className="font-mono text-slate-200">{candidate.name || candidate.id}</span>
                                    <span className="font-mono text-slate-400">P {candidate.prefillTp || 1}×{candidate.prefillReplicas || 1}</span>
                                    <span className="font-mono text-slate-400">D {candidate.decodeTp || 1}×{candidate.decodeReplicas || 1}</span>
                                    {candidate.predicted && <span className="text-slate-500">TTFT {candidate.predicted.ttftMs}ms · {candidate.predicted.throughputTps} tok/s</span>}
                                    <button type="button" disabled={candidate.deployable === false} onClick={() => applyAicCandidate(candidate)} className="ml-auto border border-cyan-500 px-2 py-1.5 text-cyan-200 disabled:opacity-40">Use this topology</button>
                                </div>)}
                            </div>}
                        </div>}
                        {catalog && guideSourceMode === 'official' && (
                            <p className="mt-3 text-[10px] text-slate-500">
                                Source: {catalog.repository || 'llm-d/llm-d'}@{catalog.ref || 'main'} / guides / {selection.guide} / {selection.accelerator} / {selection.modelServer}
                            </p>
                        )}
                        <label className={`mt-4 flex cursor-pointer items-start gap-3 border p-3 ${preserveDeployment ? 'border-cyan-400/40 bg-cyan-400/[0.07]' : 'border-slate-800 bg-slate-950/40'}`}>
                            <input
                                type="checkbox"
                                checked={preserveDeployment}
                                onChange={(event) => setPreserveDeployment(event.target.checked)}
                                className="mt-0.5 accent-cyan-400"
                            />
                            <span>
                                <span className="block text-xs font-semibold text-slate-200">Keep deployment after successful evaluation</span>
                                <span className="mt-1 block text-[10px] leading-4 text-slate-500">
                                    On success, keep the namespace and Model API for Simulation and Monitoring. Failed or cancelled evaluations always release Pods, XPU claims, and the namespace.
                                </span>
                            </span>
                        </label>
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
                            <div className="mb-3 grid grid-cols-2 gap-2 text-xs md:grid-cols-3">
                                <div><span className="block text-slate-600">Selected accelerator</span><span className="text-slate-300">{String(planResult.source?.accelerator || selection.accelerator).toUpperCase()} · {summary.availableAccelerators ?? planResult.machineProfile?.accelerator?.count ?? 0} available{planResult.machineProfile?.accelerator?.model ? ` · ${planResult.machineProfile.accelerator.model}` : ''}</span></div>
                                <div><span className="block text-slate-600">Replicas</span><span className="text-slate-300">{summary.guideReplicas ?? '—'} → {summary.plannedReplicas ?? '—'}</span></div>
                                <div><span className="block text-slate-600">Tensor parallel</span><span className="text-slate-300">TP {summary.tensorParallelSize ?? tensorParallelSize}</span></div>
                            </div>
                            {(validation.errors || []).map((error) => <p key={error} className="mb-1 text-xs text-red-300">Error: {error}</p>)}
                            {(validation.warnings || []).map((warning) => <p key={warning} className="mb-1 text-xs text-amber-300">Warning: {warning}</p>)}
                            <div className="mt-3">
                                <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-400">
                                    <FileCode className="h-3.5 w-3.5" /> Deployment configuration preview (published artifact is the deployment source)
                                </div>
                                <textarea readOnly value={planResult.plannedDeployment?.content || ''} rows={18} spellCheck={false}
                                    className="w-full resize-y border border-slate-800 bg-slate-950 p-3 font-mono text-[10px] leading-relaxed text-slate-300 outline-none" />
                            </div>
                            <div className="mt-4 flex justify-end">
                                <button type="button" disabled={validation.status === 'invalid' || publishing} onClick={sendGuideToEvaluate}
                                    className="inline-flex h-9 items-center gap-2 border border-emerald-500 bg-emerald-500/10 px-3 text-xs text-emerald-200 disabled:opacity-40">
                                    {publishing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Publish and return to Evaluate
                                </button>
                            </div>
                        </section>
                    )}
                </div>

            <div className="flex justify-end border border-slate-800 bg-slate-900/40 px-4 py-3 text-xs text-slate-500">
                <button onClick={() => onNavigate('optimization-evaluate')} className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200">
                    Open Evaluate <ChevronRight className="h-3 w-3" />
                </button>
            </div>
        </section>
    );
}
