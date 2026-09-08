// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
//
// Configuration resource page (GPUStack-style). Produce a deployable
// configuration from an llm-d guide template (primary) or an AIC prediction
// (optional recommendation), then publish an immutable artifact for Evaluate.

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronRight, FileCode, Loader2, Send, Upload, WandSparkles, X } from 'lucide-react';
import { loadGuideCatalog, planGuideDeployment, prepareGuideSource } from './OptimizationWorkspace/guidePlanningBackend';
import { checkAicSupport, searchAicCandidates } from './OptimizationWorkspace/candidateBackend';
import { loadClusterOverview, loadClusters, selectCluster } from './OptimizationWorkspace/clusterBackend';
import { loadConfigurationCapabilities, renderConfiguration, saveConfiguration } from './OptimizationWorkspace/configurationBackend';
import { MultiSelectDropdown } from './common/MultiSelectDropdown';
import { listStorageVolumes } from './StorageManagement/storageManagementBackend';
import { listModelCacheEntries } from './ModelCache/modelCacheBackend';
import { sourceRepository } from './ModelCache/modelCachePresentation';
import { createPlanningSession } from '../features/evaluation/planningSession';
import { StorageVolumeSelect } from './common/StorageVolumeSelect';

const PREFILL_KEY = 'prism_evaluate_prefill_workloads';
const ARTIFACT_KEY = 'prism_evaluate_configuration_artifact';
const INTENT_KEY = 'prism_evaluate_pending_intent';
const MODEL_MARKET_DRAFT_KEY = 'prism_model_market_draft';

const inputClass =
    'mt-1 h-9 w-full border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100 outline-none focus:border-cyan-500';
const labelClass = 'text-[11px] font-medium uppercase tracking-wide text-slate-400';
const normalizeModelRepository = (value) => String(value || '').split('@')[0].trim().toLowerCase();

const PRECISE_DEFAULT_RATE_STAGES = [
    [1, 20], [2, 20], [4, 20],
];

const defaultBenchmark = (guide = '') => ({
    harness: 'inference-perf',
    workload: 'sanity_random.yaml',
    parallelism: 1,
    wait_timeout_seconds: 1800,
    ...(guide === 'pd-disaggregation' ? {
        matrix: [{ isl: 1024, osl: 128 }],
        concurrency_stages: [
            { concurrency: 1, num_requests: 8 },
            { concurrency: 4, num_requests: 16 },
        ],
        warmup_requests: 1,
    } : guide === 'precise-prefix-cache-routing' ? {
        // Keep the default suitable for validation on a development cluster. Larger
        // saturation sweeps remain available by editing these values in Evaluation.
        shared_prefix: {
            num_groups: 12,
            num_prompts_per_group: 2,
            system_prompt_len: 1024,
            question_len: 128,
            output_len: 128,
            enable_multi_turn_chat: false,
            interval: 10,
            stages: PRECISE_DEFAULT_RATE_STAGES.map(([rate, duration]) => ({ rate, duration })),
        },
    } : {}),
});

function slug(value) {
    return String(value || 'workload')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 40) || 'workload';
}

function integerVariants(value, fallback, label) {
    const values = String(value || fallback).split(',').map((item) => Number(item.trim())).filter(Number.isFinite);
    const unique = [...new Set(values)];
    if (!unique.length || unique.some((item) => !Number.isInteger(item) || item < 1)) {
        throw new Error(`${label} variants must be comma-separated positive integers`);
    }
    return unique;
}

function estimateModelResources(modelName, acceleratorCount, acceleratorMemoryGiB = 24) {
    const match = String(modelName || '').match(/(?:^|[-_/])(\d+(?:\.\d+)?)b(?:[-_/]|$)/i);
    if (!match) return null;
    const parametersBillions = Number(match[1]);
    const estimatedWeightMemoryGiB = Number((parametersBillions * 2 * 1.2 * 1e9 / 1024 ** 3).toFixed(1));
    const recommendedTp = Math.max(1, Math.ceil(estimatedWeightMemoryGiB / (acceleratorMemoryGiB * 0.9)));
    return {
        parametersBillions,
        estimatedWeightMemoryGiB,
        acceleratorMemoryGiB,
        recommendedTp,
        maxReplicas: acceleratorCount > 0 ? Math.floor(acceleratorCount / recommendedTp) : null,
    };
}

function sendWorkloadsToEvaluate(workloads, artifact, onNavigate) {
    sessionStorage.setItem(PREFILL_KEY, JSON.stringify(workloads));
    sessionStorage.setItem(ARTIFACT_KEY, JSON.stringify(artifact));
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

export default function OptimizationConfiguration({ onNavigate, onCancel, onPublished, sharedContext, initialGuide, initialArtifact, editorResources, onBusyChange, embedded = false }) {
    const [modelMarketDraft] = useState(() => {
        if (embedded) return null;
        try {
            const draft = JSON.parse(sessionStorage.getItem(MODEL_MARKET_DRAFT_KEY) || 'null');
            sessionStorage.removeItem(MODEL_MARKET_DRAFT_KEY);
            return draft;
        } catch {
            sessionStorage.removeItem(MODEL_MARKET_DRAFT_KEY);
            return null;
        }
    });
    const [clusters, setClusters] = useState([]);
    const [clustersLoading, setClustersLoading] = useState(true);
    const [clusterSessionLoading, setClusterSessionLoading] = useState(false);
    const [clusterError, setClusterError] = useState('');
    const [clusterReloadToken, setClusterReloadToken] = useState(0);
    const [selectedClusterId, setSelectedClusterId] = useState(
        () => sessionStorage.getItem('prism_cluster_server_id') || '',
    );
    const [localConnectedCluster, setConnectedCluster] = useState(null);
    const sharedCluster = sharedContext?.cluster;
    const connectedCluster = useMemo(() => sharedCluster ? (sharedCluster.session_id ? {
        sessionId: sharedCluster.session_id, serverId: sharedCluster.id,
        name: sharedCluster.name, transport: sharedCluster.transport,
    } : null) : localConnectedCluster, [sharedCluster, localConnectedCluster]);
    const [localClusterHardware, setClusterHardware] = useState(null);
    const clusterHardware = sharedContext?.clusterHardware ?? localClusterHardware;
    const [clusterHardwareLoading, setClusterHardwareLoading] = useState(false);

    // Shared model context.
    const [localModel, setModel] = useState('Qwen/Qwen3-0.6B');
    const model = sharedContext?.model ?? localModel;
    const [localModelSource, setModelSource] = useState('auto-cache');
    const modelSource = sharedContext?.modelSource ?? localModelSource;
    const [localModelPath, setModelPath] = useState('/mnt/data/huggingface-cache');
    const modelPath = sharedContext?.modelPath ?? localModelPath;
    const [localDeploymentName, setDeploymentName] = useState('');
    const deploymentName = sharedContext?.deploymentName ?? localDeploymentName;
    // "auto-cache" no longer accepts a free-typed path: it must come from a
    // registered Model Cache storage volume so the model's presence there can
    // actually be verified before allowing Generate/Deploy. `local-disk`
    // volumes patch a raw hostPath volume into the previewed Guide manifest
    // (see server/guidePlanning.ts); `nfs`/`dynamic-pvc` volumes patch a
    // `persistentVolumeClaim` volume referencing the volume's already
    // provisioned `pvcName` instead (same PVC the real deploy path resolves
    // via `runtime.storageVolumeId` -> `storage_mount.py::resolve_mount()`).
    const [localModelCacheVolumeId, setModelCacheVolumeId] = useState('');
    const modelCacheVolumeId = sharedContext?.storageVolumeId ?? localModelCacheVolumeId;
    const [modelCacheVolumes, setModelCacheVolumes] = useState([]);
    const [modelCacheVolumesLoading, setModelCacheVolumesLoading] = useState(false);
    const [modelCacheVolumesError, setModelCacheVolumesError] = useState('');
    const [modelCacheEntries, setModelCacheEntries] = useState([]);
    const [modelCacheEntriesLoading, setModelCacheEntriesLoading] = useState(false);
    const [modelCacheEntriesError, setModelCacheEntriesError] = useState('');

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
    const [replicaVariants, setReplicaVariants] = useState('1');
    const [tensorParallelVariants, setTensorParallelVariants] = useState('1');
    const [prefillReplicas, setPrefillReplicas] = useState(1);
    const [prefillTensorParallelSize, setPrefillTensorParallelSize] = useState(1);
    const [prefillReplicaVariants, setPrefillReplicaVariants] = useState('1');
    const [prefillTensorParallelVariants, setPrefillTensorParallelVariants] = useState('1');
    const [pdTopologyVariants, setPdTopologyVariants] = useState('');
    const [guideVariant, setGuideVariant] = useState('vllm');
    const [customParametersText, setCustomParametersText] = useState('[]');
    const [maxModelLen, setMaxModelLen] = useState(16384);
    const [maxNumSeqs, setMaxNumSeqs] = useState(64);
    const [gpuMemoryUtilization, setGpuMemoryUtilization] = useState(0.9);
    const [blockSize, setBlockSize] = useState(64);
    const [maxNumBatchedTokens, setMaxNumBatchedTokens] = useState(2048);
    const [localImageMode, setImageMode] = useState('use-upstream-image');
    const imageMode = sharedContext?.imageMode ?? localImageMode;
    const [localImage, setImage] = useState('ghcr.io/llm-d/llm-d-xpu:v0.9.0');
    const image = sharedContext?.image ?? localImage;
    const [localBuildSourceUrl, setBuildSourceUrl] = useState('');
    const buildSourceUrl = sharedContext?.buildSourceUrl ?? localBuildSourceUrl;
    const [planning, setPlanning] = useState(false);
    const [planResult, setPlanResult] = useState(null);
    const [generatedYaml, setGeneratedYaml] = useState('');
    const [planError, setPlanError] = useState('');
    const [uploadingConfiguration, setUploadingConfiguration] = useState(false);
    const [uploadError, setUploadError] = useState('');

    // AIC state.
    const [aicSystem] = useState('b60');
    const [aicBackend] = useState('vllm');
    const [aicLoading, setAicLoading] = useState(false);
    const [aicError, setAicError] = useState('');
    const [aicCandidates, setAicCandidates] = useState(null);
    const [pdRecommendation, setPdRecommendation] = useState(false);
    const [publishing, setPublishing] = useState(false);
    const [publishError, setPublishError] = useState('');
    const [planInSession] = useState(() => createPlanningSession(planGuideDeployment));
    const [progress, setProgress] = useState('');
    const [elapsedSeconds, setElapsedSeconds] = useState(0);
    const operationBusy = planning || publishing || uploadingConfiguration;
    useEffect(() => {
        onBusyChange?.(operationBusy);
        return () => onBusyChange?.(false);
    }, [operationBusy, onBusyChange]);
    useEffect(() => {
        if (!operationBusy) return undefined;
        const started = Date.now();
        setElapsedSeconds(0);
        const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
        return () => window.clearInterval(timer);
    }, [operationBusy]);
    const [pendingIntent] = useState(() => {
        try {
            return JSON.parse(sessionStorage.getItem(INTENT_KEY) || 'null');
        } catch {
            return null;
        }
    });
    const [initialTarget] = useState(() => ({
        guide: initialGuide || pendingIntent?.workloads?.[0]?.guide,
        variant: initialArtifact?.deployable_configuration?.content?.guideVariant || initialArtifact?.deployable_configuration?.content?.guide_variant,
        modelServer: sharedContext?.modelServer || pendingIntent?.runtime?.model_server,
    }));
    const [baselineTypes, setBaselineTypes] = useState(
        () => pendingIntent?.baseline_types || (pendingIntent?.baseline_type ? [pendingIntent.baseline_type] : []),
    );
    const returnFromConfiguration = () => {
        if (onCancel) onCancel();
        else onNavigate(pendingIntent?.return_target || 'optimization-evaluate');
    };

    useEffect(() => {
        if (sharedContext?.cluster?.id) setSelectedClusterId(sharedContext.cluster.id);
        setPlanResult(null);
    }, [sharedContext?.cluster?.id, model, modelSource, modelPath, modelCacheVolumeId, imageMode, image, buildSourceUrl, deploymentName]);

    useEffect(() => {
        const content = initialArtifact?.deployable_configuration?.content;
        if (!content) return;
        const decode = content.decode || content.serving || {};
        const prefill = content.prefill || {};
        const replicas = decode.replicaCount ?? decode.replicas ?? 1;
        const tp = decode.tensorParallelSize ?? decode.tensor_parallel_size ?? 1;
        const prefillReplicas = prefill.replicaCount ?? prefill.replicas ?? 1;
        const prefillTp = prefill.tensorParallelSize ?? prefill.tensor_parallel_size ?? 1;
        setReplicas(replicas);
        setReplicaVariants(String(replicas));
        setTensorParallelSize(tp);
        setTensorParallelVariants(String(tp));
        setPrefillReplicas(prefillReplicas);
        setPrefillReplicaVariants(String(prefillReplicas));
        setPrefillTensorParallelSize(prefillTp);
        setPrefillTensorParallelVariants(String(prefillTp));
        setMaxModelLen(decode.maxModelLen ?? decode.max_model_len ?? 16384);
        setMaxNumSeqs(decode.maxNumSeqs ?? decode.max_num_seqs ?? 64);
        setGuideVariant(content.guideVariant || content.guide_variant || 'vllm');
        const parameters = content.customParameters || content.custom_parameters || [];
        const controls = { 'max-num-seqs': setMaxNumSeqs, 'gpu-memory-utilization': setGpuMemoryUtilization, 'block-size': setBlockSize, 'max-num-batched-tokens': setMaxNumBatchedTokens };
        parameters.forEach((item) => controls[item.name]?.(Number(item.value)));
        setCustomParametersText(JSON.stringify(parameters.filter((item) => !controls[item.name])));
    }, [initialArtifact]);

    useEffect(() => {
        if (!modelMarketDraft) return;
        const parsedReplicas = Number(modelMarketDraft.replicas);
        const parsedTp = Number(modelMarketDraft.tp);
        setModel(modelMarketDraft.model || 'Qwen/Qwen3-0.6B');
        setDeploymentName(modelMarketDraft.deployName || '');
        setModelSource('auto-cache');
        setModelPath('/mnt/data/huggingface-cache');
        setSelectedClusterId(modelMarketDraft.cluster || '');
        // Carry over the storage volume chosen on Model Market's one-click
        // deployment form -- the volumes list for this cluster hasn't loaded
        // yet, but the effect below re-selects it once fetched as long as it
        // still exists and is ready (same fallback logic as manual picking).
        if (modelMarketDraft.storageVolumeId) setModelCacheVolumeId(modelMarketDraft.storageVolumeId);
        if (Number.isInteger(parsedReplicas) && parsedReplicas > 0) {
            setReplicas(parsedReplicas);
            setReplicaVariants(String(parsedReplicas));
        }
        if (Number.isInteger(parsedTp) && parsedTp > 0) {
            setTensorParallelSize(parsedTp);
            setTensorParallelVariants(String(parsedTp));
        }
        setMaxModelLen(modelMarketDraft.model?.includes('deepseek') ? 8192 : 4096);
    }, [modelMarketDraft]);
    useEffect(() => {
        if (embedded) { setClustersLoading(false); return undefined; }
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
    }, [clusterReloadToken, embedded]);

    useEffect(() => {
        if (embedded) return undefined;
        if (!selectedClusterId) {
            setConnectedCluster(null);
            setClusterHardware(null);
            persistClusterSession(null);
            return undefined;
        }
        let active = true;
        setConnectedCluster(null);
        setClusterHardware(null);
        setClusterSessionLoading(true);
        setClusterHardwareLoading(true);
        setClusterError('');
        resolveClusterSession(selectedClusterId)
            .then((cluster) => {
                if (!active) return;
                persistClusterSession(cluster);
                setConnectedCluster(cluster);
                loadClusterOverview(selectedClusterId)
                    .then((overview) => active && setClusterHardware(overview?.kubernetes?.hardware || null))
                    .catch(() => active && setClusterHardware(null))
                    .finally(() => active && setClusterHardwareLoading(false));
            })
            .catch((error) => {
                if (!active) return;
                persistClusterSession(null);
                setClusterHardware(null);
                setClusterHardwareLoading(false);
                setClusterError(error.message || 'Could not activate the selected cluster');
            })
            .finally(() => {
                if (!active) return;
                setClusterSessionLoading(false);
            });
        return () => { active = false; };
    }, [selectedClusterId, embedded]);

    // Model Cache storage volumes registered for the selected cluster --
    // "auto-cache" mode must pick one of these instead of typing a raw path,
    // so the model's actual presence can be verified (see effect below).
    // All volume kinds are offered: `local-disk` resolves to a raw hostPath
    // patch, `nfs`/`dynamic-pvc` resolve to the volume's already-provisioned
    // PVC (`pvcName`) -- both are handled by the picker/derivation below.
    useEffect(() => {
        if (embedded) return undefined;
        if (modelSource !== 'auto-cache' || !selectedClusterId) {
            setModelCacheVolumes([]);
            setModelCacheVolumesError('');
            return undefined;
        }
        let active = true;
        setModelCacheVolumesLoading(true);
        setModelCacheVolumesError('');
        // Fetch every status (not just "ready") so the picker can show
        // non-ready volumes as visible-but-unselectable instead of hiding
        // them entirely.
        listStorageVolumes({ clusterId: selectedClusterId, purpose: 'model-cache' })
            .then((items) => {
                if (!active) return;
                setModelCacheVolumes(items);
                setModelCacheVolumeId((current) => {
                    if (items.some((item) => item.id === current && item.status === 'ready')) return current;
                    return items.find((item) => item.status === 'ready')?.id || '';
                });
            })
            .catch((error) => {
                if (!active) return;
                setModelCacheVolumes([]);
                setModelCacheVolumesError(error.message || 'Could not load Model Cache storage volumes');
            })
            .finally(() => active && setModelCacheVolumesLoading(false));
        return () => { active = false; };
    }, [modelSource, selectedClusterId, embedded]);

    // Derive the hostPath (local-disk) from the selected Model Cache volume --
    // sent as `modelPath`/`mountPath` exactly as before, just no longer
    // hand-typed by the user. `nfs`/`dynamic-pvc` volumes have no hostPath;
    // their PVC is referenced instead via `storageVolumeId` in the requests
    // built below (planningRequest/candidateConfig.runtime).
    useEffect(() => {
        if (modelSource !== 'auto-cache') return;
        const volume = modelCacheVolumes.find((item) => item.id === modelCacheVolumeId);
        setModelPath(volume?.localDisk?.hostPath || '');
    }, [modelSource, modelCacheVolumeId, modelCacheVolumes]);


    // Verify the requested model is actually downloaded (status "ready") onto
    // the selected storage volume -- if not, the volume cannot be used to
    // complete this configuration until an admin downloads it via the Model
    // Cache page (see canGenerate/publishWorkload guards below).
    useEffect(() => {
        if (embedded) return undefined;
        if (modelSource !== 'auto-cache' || !modelCacheVolumeId) {
            setModelCacheEntries([]);
            setModelCacheEntriesError('');
            return undefined;
        }
        let active = true;
        setModelCacheEntriesLoading(true);
        setModelCacheEntriesError('');
        listModelCacheEntries({ clusterId: selectedClusterId, storageVolumeId: modelCacheVolumeId })
            .then((items) => {
                if (!active) return;
                setModelCacheEntries(items);
            })
            .catch((error) => {
                if (!active) return;
                setModelCacheEntries([]);
                setModelCacheEntriesError(error.message || 'Could not check Model Cache entries for this storage volume');
            })
            .finally(() => active && setModelCacheEntriesLoading(false));
        return () => { active = false; };
    }, [modelSource, modelCacheVolumeId, selectedClusterId, embedded]);

    useEffect(() => {
        const requested = pendingIntent?.workloads?.[0];
        if (!requested || embedded) return;
        setModel(requested.model || 'Qwen/Qwen3-0.6B');
        setReplicas(requested.decode_replicas || requested.replicas || 1);
        setTensorParallelSize(requested.decode_tensor_parallel_size || requested.tensor_parallel_size || 1);
        setReplicaVariants(String(requested.decode_replicas || requested.replicas || 1));
        setTensorParallelVariants(String(requested.decode_tensor_parallel_size || requested.tensor_parallel_size || 1));
        setImageMode(pendingIntent?.runtime?.image_mode || 'use-upstream-image');
        setImage((current) => pendingIntent?.runtime?.image || pendingIntent?.runtime?.build_image_name || current);
        setBuildSourceUrl(pendingIntent?.runtime?.build_source_url || '');
        const requestedPath = pendingIntent?.runtime?.mount_path || requested.mount_path || '';
        setModelPath(requestedPath);
        setModelSource(pendingIntent?.runtime?.model_source || (requestedPath ? 'shared-path' : 'auto-cache'));
        setModelCacheVolumeId(pendingIntent?.runtime?.storage_volume_id || '');
        setDeploymentName(pendingIntent?.deployment_name || '');
    }, [pendingIntent, embedded]);

    useEffect(() => {
        let active = true;
        setCatalogLoading(true);
        (editorResources ? Promise.resolve([editorResources.catalog, editorResources.capabilities]) : Promise.all([loadGuideCatalog(), loadConfigurationCapabilities()]))
            .then(([payload, capabilityPayload]) => {
                if (!active) return;
                const supported = new Map((capabilityPayload.providers || []).map((item) => [item.id, item]));
                const annotated = {
                    ...payload,
                    guides: (payload.guides || []).map((guide) => {
                        const deploymentCapability = supported.get(guide.id) || null;
                        const allowedAccelerators = new Set(deploymentCapability?.accelerators || []);
                        const allowedModelServers = new Set(deploymentCapability?.model_servers || []);
                        return {
                            ...guide,
                            deploymentCapability,
                            accelerators: deploymentCapability ? (guide.accelerators || [])
                                .filter((accelerator) => allowedAccelerators.has(accelerator.id))
                                .map((accelerator) => ({
                                    ...accelerator,
                                    modelServers: (accelerator.modelServers || []).filter((server) => allowedModelServers.has(server.id)),
                                }))
                                .filter((accelerator) => accelerator.modelServers.length) : guide.accelerators,
                        };
                    }),
                };
                setCatalog(annotated);
                const requestedGuide = initialTarget.guide;
                const guide = annotated.guides.find((item) => item.id === requestedGuide && item.deploymentCapability)
                    || annotated.guides.find((item) => item.deploymentCapability);
                const accelerator = guide?.accelerators?.[0];
                const modelServer = accelerator?.modelServers?.find((item) => item.id.toLowerCase() === String(initialTarget.modelServer).toLowerCase()) || accelerator?.modelServers?.[0];
                setSelection({
                    guide: guide?.id || '',
                    accelerator: accelerator?.id || '',
                    modelServer: initialTarget.modelServer?.toLowerCase() || modelServer?.id || '',
                });
                setGuideVariant(initialTarget.variant || (guide?.id === 'tiered-prefix-cache' ? guide.deploymentCapability?.evaluation?.default_variant || guide.deploymentCapability?.variants?.[0] || '' : guide?.id === 'pd-disaggregation' ? 'vllm' : ''));
                if (!pendingIntent?.baseline_types && !pendingIntent?.baseline_type) {
                    setBaselineTypes(guide?.id === 'precise-prefix-cache-routing' ? ['kubernetes-service'] : []);
                }
            })
            .catch((error) => active && setCatalogError(error.message || 'Could not load guide catalog'))
            .finally(() => active && setCatalogLoading(false));
        return () => { active = false; };
    }, [pendingIntent, initialTarget, editorResources]);

    const guides = catalog?.guides || [];
    const selectedGuide = guides.find((item) => item.id === selection.guide);
    const accelerators = selectedGuide?.accelerators || [];
    const selectedAccelerator = accelerators.find((item) => item.id === selection.accelerator);
    const modelServers = selectedAccelerator?.modelServers || [];
    const selectedModelServer = modelServers.find((item) => item.id === selection.modelServer);
    const guideVariants = useMemo(() => (
        selection.guide === 'tiered-prefix-cache'
            ? selectedGuide?.deploymentCapability?.variants || []
            : selectedModelServer?.variants || []
    ), [selection.guide, selectedGuide, selectedModelServer]);
    const effectiveBaselineTypes = baselineTypes.filter((baseline) => (
        baseline === 'direct-vllm'
        || (baseline === 'optimized-baseline' && ['pd-disaggregation', 'tiered-prefix-cache'].includes(selection.guide))
        || (baseline === 'kubernetes-service' && selection.guide === 'precise-prefix-cache-routing')
        || (baseline === 'router-neutral' && selection.guide === 'optimized-baseline' && Number(replicas) >= 2)
    ));
    const launchBaselineTypes = selection.guide === 'precise-prefix-cache-routing'
        ? ['kubernetes-service', ...effectiveBaselineTypes.filter((item) => item !== 'kubernetes-service')]
        : effectiveBaselineTypes;
    const liveModelAdvice = useMemo(
        () => estimateModelResources(
            model,
            Number(clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? 0),
        ),
        [model, clusterHardware],
    );
    const configurationInputErrors = useMemo(() => {
        const errors = [];
        const parse = (value, label) => {
            const parts = String(value).split(',').map((item) => item.trim());
            const numbers = parts.map(Number);
            if (parts.some((item) => !item) || numbers.some((item) => !Number.isInteger(item) || item < 1)) {
                errors.push(`${label} must contain comma-separated positive integers.`);
                return [];
            }
            return [...new Set(numbers)];
        };
        const replicaValues = parse(replicaVariants, 'Replica variants');
        const tpValues = parse(tensorParallelVariants, 'TP variants');
        const isPd = selection.guide === 'pd-disaggregation';
        const prefillReplicaValues = isPd ? parse(prefillReplicaVariants, 'Prefill replica variants') : [1];
        const prefillTpValues = isPd ? parse(prefillTensorParallelVariants, 'Prefill TP variants') : [1];
        const explicitPdTopologies = String(pdTopologyVariants).trim() ? String(pdTopologyVariants).split(',').map((item) => item.trim()) : [];
        if (explicitPdTopologies.some((item) => !/^\d+\s*:\s*\d+$/.test(item))) errors.push('Explicit P/D topologies must use P:D pairs such as 1:1,2:2,1:3,3:1.');
        if (explicitPdTopologies.length > 16 || (!explicitPdTopologies.length && replicaValues.length * tpValues.length * prefillReplicaValues.length * prefillTpValues.length > 16)) errors.push('The topology sweep may contain at most 16 combinations.');
        const available = Number(clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? 0);
        for (const prefillTp of prefillTpValues) {
            for (const prefillReplicaCount of prefillReplicaValues) {
                for (const tp of tpValues) {
                    if (liveModelAdvice && tp < liveModelAdvice.recommendedTp) errors.push(`TP ${tp} is too small for ${model}; use TP ${liveModelAdvice.recommendedTp} or greater.`);
                    for (const replicaCount of replicaValues) {
                        const requested = replicaCount * tp + (isPd ? prefillReplicaCount * prefillTp : 0);
                        if (available && requested > available) errors.push(`${isPd ? `P R${prefillReplicaCount}/TP${prefillTp} + D R` : 'R'}${replicaCount}/TP${tp} needs ${requested} accelerators; only ${available} are available to Prism.`);
                    }
                }
            }
        }
        if (isPd && liveModelAdvice && prefillTpValues.some((value) => value < liveModelAdvice.recommendedTp)) errors.push(`Prefill TP is too small for ${model}; use TP ${liveModelAdvice.recommendedTp} or greater.`);
        if (isPd && !['vllm', 'vllm-rdma'].includes(guideVariant)) errors.push('P/D guide variant must be vllm or vllm-rdma.');
        if (selection.guide === 'tiered-prefix-cache' && !guideVariants.includes(guideVariant)) errors.push('Select a supported tiered-prefix-cache variant.');
        try {
            const custom = JSON.parse(customParametersText || '[]');
            if (!Array.isArray(custom)) errors.push('Custom parameters must be a JSON array.');
            else if (custom.some((item) => !item || !['prefill', 'decode', 'both'].includes(item.target) || !['argument', 'environment'].includes(item.kind) || !item.name || item.value == null)) errors.push('Each custom parameter requires target, kind, name, and value.');
        } catch {
            errors.push('Custom parameters must be valid JSON.');
        }
        if (!Number.isInteger(Number(maxModelLen)) || Number(maxModelLen) < 1) errors.push('Maximum model length must be a positive integer.');
        if (!Number.isInteger(Number(maxNumSeqs)) || Number(maxNumSeqs) < 1) errors.push('Maximum concurrent sequences must be a positive integer.');
        if (!(Number(gpuMemoryUtilization) >= 0.1 && Number(gpuMemoryUtilization) <= 1)) errors.push('GPU/XPU memory utilization must be between 0.1 and 1.0.');
        if (!Number.isInteger(Number(blockSize)) || Number(blockSize) < 1) errors.push('Block size must be a positive integer.');
        if (!Number.isInteger(Number(maxNumBatchedTokens)) || Number(maxNumBatchedTokens) < 1) errors.push('Maximum batched tokens must be a positive integer.');
        return [...new Set(errors)];
    }, [replicaVariants, tensorParallelVariants, prefillReplicaVariants, prefillTensorParallelVariants, pdTopologyVariants, clusterHardware, liveModelAdvice, model, maxModelLen, maxNumSeqs, gpuMemoryUtilization, blockSize, maxNumBatchedTokens, selection.guide, guideVariant, guideVariants, customParametersText]);

    useEffect(() => {
        if (!sharedContext?.modelServer) return;
        setSelection((current) => ({ ...current, modelServer: sharedContext.modelServer.toLowerCase() }));
        setPlanResult(null);
    }, [sharedContext?.modelServer]);

    const selectGuide = (guide) => {
        const next = guides.find((item) => item.id === guide);
        const accelerator = next?.accelerators?.[0];
        setSelection({
            guide,
            accelerator: accelerator?.id || '',
            modelServer: sharedContext?.modelServer?.toLowerCase() || accelerator?.modelServers?.[0]?.id || '',
        });
        if (guide === 'pd-disaggregation') setGuideVariant('vllm');
        else if (guide === 'tiered-prefix-cache') setGuideVariant(next?.deploymentCapability?.variants?.includes('native/cpu/base') ? 'native/cpu/base' : next?.deploymentCapability?.variants?.[0] || '');
        else setGuideVariant('');
        setBaselineTypes(guide === 'precise-prefix-cache-routing' ? ['kubernetes-service'] : []);
    };
    const selectAccelerator = (accelerator) => {
        const next = accelerators.find((item) => item.id === accelerator);
        setSelection((current) => ({ ...current, accelerator, modelServer: sharedContext?.modelServer?.toLowerCase() || next?.modelServers?.[0]?.id || '' }));
    };

    // Model Cache validation for "auto-cache" mode: the selected storage
    // volume can only be used once the requested model is actually present
    // and "ready" in that volume's Model Cache entries.
    const modelCacheValidation = useMemo(() => {
        if (modelSource !== 'auto-cache') return { state: 'not-applicable' };
        if (sharedContext?.cacheValidation) return sharedContext.cacheValidation;
        if (modelCacheVolumesLoading || modelCacheEntriesLoading) return { state: 'loading' };
        if (modelCacheVolumesError) return { state: 'error', message: modelCacheVolumesError };
        if (!modelCacheVolumeId) return { state: 'no-volume', message: 'Select a Model Cache storage volume registered for this cluster.' };
        if (modelCacheEntriesError) return { state: 'error', message: modelCacheEntriesError };
        const trimmed = model.trim();
        if (!trimmed) return { state: 'no-model' };
        const expected = normalizeModelRepository(trimmed);
        const ready = modelCacheEntries.some((entry) => (
            entry.status === 'ready' && normalizeModelRepository(sourceRepository(entry)) === expected
        ));
        if (!ready) {
            return {
                state: 'missing',
                message: `"${trimmed}" is not cached (ready) on this storage volume. Ask an admin to download it on the Model Cache page before using this volume.`,
            };
        }
        return { state: 'ready' };
    }, [modelSource, modelCacheVolumesLoading, modelCacheEntriesLoading, modelCacheVolumesError, modelCacheVolumeId, modelCacheEntriesError, model, modelCacheEntries, sharedContext?.cacheValidation]);

    // The volume object backing modelCacheVolumeId, when in "auto-cache" mode.
    const selectedModelCacheVolume = useMemo(
        () => (modelSource === 'auto-cache' ? sharedContext?.storageVolume || modelCacheVolumes.find((item) => item.id === modelCacheVolumeId) || null : null),
        [modelSource, modelCacheVolumes, modelCacheVolumeId, sharedContext?.storageVolume],
    );

    const canGenerate = useMemo(
        () => Boolean(connectedCluster?.sessionId && selectedModelServer && selection.guide && selection.accelerator && selection.modelServer && model.trim())
            && (modelSource === 'huggingface'
                || (modelSource === 'auto-cache' && modelCacheValidation.state === 'ready')
                || (modelSource === 'shared-path' && modelPath.startsWith('/') && !modelPath.split('/').includes('..')))
            && (guideSourceMode === 'official'
                || (guideSourceMode === 'local' && localGuidePath.trim())
                || (guideSourceMode === 'remote' && remoteGuideRepository.trim() && remoteGuideRef.trim() && remoteGuidePath.trim()))
            && Number.isInteger(Number(replicas)) && Number(replicas) >= 1
            && Number.isInteger(Number(tensorParallelSize)) && Number(tensorParallelSize) >= 1
            && configurationInputErrors.length === 0
            && (selection.guide !== 'pd-disaggregation' || (
                Number.isInteger(Number(prefillReplicas)) && Number(prefillReplicas) >= 1
                && Number.isInteger(Number(prefillTensorParallelSize)) && Number(prefillTensorParallelSize) >= 1
            )),
        [connectedCluster, selectedModelServer, selection, model, modelSource, modelPath, modelCacheValidation, guideSourceMode, localGuidePath, remoteGuideRepository, remoteGuideRef, remoteGuidePath, replicas, tensorParallelSize, prefillReplicas, prefillTensorParallelSize, configurationInputErrors],
    );

    const requireSelectedCluster = async () => {
        if (embedded && connectedCluster?.sessionId) return connectedCluster;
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

    const planningRequest = (current, replicaCount, tpCount, prefillReplicaCount = Number(prefillReplicas), prefillTpCount = Number(prefillTensorParallelSize), guideSelection = selection) => ({
        ...guideSelection,
        source: guideSourceMode === 'local'
            ? { mode: 'local', path: localGuidePath.trim() }
            : guideSourceMode === 'remote'
                ? { mode: 'remote', repository: remoteGuideRepository.trim(), ref: remoteGuideRef.trim(), path: remoteGuidePath.trim() }
                : { mode: 'official' },
        model: model.trim(),
        modelSource,
        modelPath: modelSource === 'huggingface' ? '' : modelPath.trim(),
        // `local-disk` Model Cache volumes patch a raw hostPath (modelPath above);
        // `nfs`/`dynamic-pvc` volumes have no hostPath and instead patch a
        // `persistentVolumeClaim` volume referencing the already-provisioned
        // PVC -- see server/guidePlanning.ts.
        modelStorageKind: modelSource === 'auto-cache' ? (selectedModelCacheVolume?.kind || '') : '',
        modelPvcClaimName: modelSource === 'auto-cache' ? (selectedModelCacheVolume?.pvcName || '') : '',
        replicas: replicaCount,
        tensorParallelSize: tpCount,
        prefillReplicas: guideSelection.guide === 'pd-disaggregation' ? prefillReplicaCount : 0,
        prefillTensorParallelSize: guideSelection.guide === 'pd-disaggregation' ? prefillTpCount : 0,
        decodeReplicas: replicaCount,
        decodeTensorParallelSize: tpCount,
        maxModelLen: Number(maxModelLen),
        maxNumSeqs: Number(maxNumSeqs),
        gpuMemoryUtilization: Number(gpuMemoryUtilization),
        runtimeImage: image.trim(),
        guideVariant: ['pd-disaggregation', 'tiered-prefix-cache'].includes(guideSelection.guide) ? guideVariant : '',
        clusterSessionId: current.sessionId,
        environment: { mode: 'current', kubernetesMode: 'required' },
    });

    const previewInputs = JSON.stringify({ selection, model, modelSource, modelPath, image, guideSourceMode, localGuidePath, remoteGuideRepository, remoteGuideRef, remoteGuidePath, replicas, tensorParallelSize, prefillReplicas, prefillTensorParallelSize, guideVariant, maxModelLen, maxNumSeqs, gpuMemoryUtilization, blockSize, maxNumBatchedTokens, customParametersText });
    useEffect(() => { setPlanResult(null); }, [previewInputs]);

    useEffect(() => {
        if (guideSourceMode !== 'official' || !selection.guide || !selection.accelerator || !selection.modelServer) return undefined;
        const timer = window.setTimeout(() => {
            prepareGuideSource({ ...selection, guideVariant }).catch(() => {});
        }, 250);
        return () => window.clearTimeout(timer);
    }, [guideSourceMode, selection, guideVariant]);

    const generate = async () => {
        setPlanning(true);
        setPlanError('');
        setPlanResult(null);
        setProgress('Preparing YAML and checking cluster capacity…');
        try {
            if (modelSource === 'auto-cache' && modelCacheValidation.state !== 'ready') {
                throw new Error(modelCacheValidation.message || 'Select a Model Cache storage volume that has this model ready before generating a configuration');
            }
            const current = await requireSelectedCluster();
            const result = await planInSession(planningRequest(current, Number(replicas), Number(tensorParallelSize)));
            setPlanResult(result);
        } catch (error) {
            setPlanError(error.message || 'Guide planning failed');
        } finally {
            setPlanning(false);
        }
    };

    const publishWorkload = async (workload, sourceName, advance = false) => {
        setPublishing(true);
        setPublishError('');
        setProgress('Preparing configuration…');
        try {
            if (modelSource === 'shared-path' && (!modelPath.startsWith('/') || modelPath.split('/').includes('..'))) {
                throw new Error('Shared model path must be an absolute path available on every selected worker node');
            }
            if (modelSource === 'auto-cache' && modelCacheValidation.state !== 'ready') {
                throw new Error(modelCacheValidation.message || 'Select a Model Cache storage volume that has this model ready before deploying');
            }
            const isPd = workload.guide === 'pd-disaggregation';
            const targetCluster = await requireSelectedCluster();
            const replicaCounts = integerVariants(replicaVariants, workload.replicas, 'Replica');
            const tpCounts = integerVariants(tensorParallelVariants, workload.tensor_parallel_size, 'TP');
            const prefillReplicaCounts = isPd ? integerVariants(prefillReplicaVariants, workload.prefill_replicas, 'Prefill replica') : [0];
            const prefillTpCounts = isPd ? integerVariants(prefillTensorParallelVariants, workload.prefill_tensor_parallel_size, 'Prefill TP') : [0];
            const explicitPdTopologies = isPd && String(pdTopologyVariants).trim()
                ? String(pdTopologyVariants).split(',').map((item) => item.trim().split(':').map(Number))
                : [];
            const variants = explicitPdTopologies.length
                ? explicitPdTopologies.flatMap(([prefillReplicaCount, replicaCount]) => prefillTpCounts.flatMap((prefillTpCount) => tpCounts.map((tpCount) => ({ prefillReplicaCount, prefillTpCount, replicaCount, tpCount }))))
                : prefillReplicaCounts.flatMap((prefillReplicaCount) => prefillTpCounts.flatMap((prefillTpCount) => replicaCounts.flatMap((replicaCount) => tpCounts.map((tpCount) => ({ prefillReplicaCount, prefillTpCount, replicaCount, tpCount })))));
            if (variants.length > 16) throw new Error('A configuration sweep is limited to 16 topology combinations');
            const customParameters = JSON.parse(customParametersText || '[]');
            const savedArtifacts = [];
            const plans = [];
            for (const [index, variant] of variants.entries()) {
                setProgress(`Preparing YAML · configuration ${index + 1} of ${variants.length}`);
                const variantPlan = await planInSession(planningRequest(targetCluster, variant.replicaCount, variant.tpCount, variant.prefillReplicaCount, variant.prefillTpCount));
                setPlanResult(variantPlan);
                if (!variantPlan.plannedDeployment?.content) throw new Error('The Guide returned an empty configuration. Retry preparing it.');
                if (variantPlan.validation?.status === 'invalid' || variantPlan.validation?.errors?.length) {
                    throw new Error(`R${variant.replicaCount} × TP${variant.tpCount}: ${(variantPlan.validation.errors || []).join('; ')}`);
                }
                const candidateConfig = {
                    schema_version: '1.0',
                    type: isPd ? 'pd' : 'baseline',
                    candidate_source: { name: sourceName },
                    target: { model: workload.model, cluster_id: targetCluster.serverId, cluster_name: targetCluster.name },
                    serving: { replicas: variant.replicaCount, tensor_parallel_size: variant.tpCount, max_model_len: Number(maxModelLen) },
                    prefill: isPd ? { replicas: variant.prefillReplicaCount, tensor_parallel_size: variant.prefillTpCount } : null,
                    decode: { replicas: variant.replicaCount, tensor_parallel_size: variant.tpCount, max_model_len: Number(maxModelLen), max_num_seqs: Number(maxNumSeqs) },
                    custom_parameters: [
                        { target: 'decode', kind: 'argument', name: 'max-num-seqs', value: String(maxNumSeqs) },
                        { target: 'decode', kind: 'argument', name: 'gpu-memory-utilization', value: String(gpuMemoryUtilization) },
                        ...(isPd ? [
                            { target: 'both', kind: 'argument', name: 'block-size', value: String(blockSize) },
                            { target: 'both', kind: 'argument', name: 'max-num-batched-tokens', value: String(maxNumBatchedTokens) },
                        ] : []),
                        ...customParameters,
                    ],
                    guide_variant: ['pd-disaggregation', 'tiered-prefix-cache'].includes(workload.guide) ? guideVariant : undefined,
                    runtime: {
                        image, imageMode, buildSourceUrl, modelServer: selection.modelServer,
                        modelSource,
                        mountPath: modelSource === 'huggingface' ? '' : modelPath.trim(),
                        // The actual Deploy providers resolve this into a PVC mount
                        // (any storage kind) via storage_mount.py::resolve_mount(),
                        // taking priority over the hostPath-only mountPath above.
                        storageVolumeId: modelSource === 'auto-cache' ? modelCacheVolumeId : '',
                    },
                };
                if (['pd-disaggregation', 'tiered-prefix-cache'].includes(workload.guide)) candidateConfig.guide_variant = guideVariant;
                setProgress(`Rendering artifact · configuration ${index + 1} of ${variants.length}`);
                const rendered = await renderConfiguration(candidateConfig, {
                    guide_ref: workload.guide,
                    template_ref: variantPlan.source?.files?.[0],
                    guide_source: variantPlan.source,
                    rendered_manifest: variantPlan.plannedDeployment?.content,
                    cluster_ref: {
                        id: targetCluster.serverId,
                        name: targetCluster.name,
                        session_id: targetCluster.sessionId,
                        connection: targetCluster.transport,
                    },
                    deployment: variantPlan.deployment,
                    deploymentName: deploymentName.trim() || undefined,
                    modelSecret: {
                        mode: 'none',
                    },
                });
                setProgress(`Saving configuration ${index + 1} of ${variants.length}`);
                const saved = await saveConfiguration(
                    rendered.deployable_configuration,
                    `${slug(workload.guide)}-${isPd ? `p${variant.prefillReplicaCount}d${variant.replicaCount}-ptp${variant.prefillTpCount}-dtp${variant.tpCount}` : `r${variant.replicaCount}-tp${variant.tpCount}`}-${Date.now().toString(36)}.yaml`,
                );
                savedArtifacts.push(saved.artifact);
                plans.push({
                    id: `${slug(workload.guide)}-${isPd ? `p${variant.prefillReplicaCount}d${variant.replicaCount}-ptp${variant.prefillTpCount}-dtp${variant.tpCount}` : `r${variant.replicaCount}-tp${variant.tpCount}`}-${index + 1}`,
                    configuration_artifact_id: saved.artifact.artifact_id,
                    include_baseline: launchBaselineTypes.length > 0,
                    baseline_type: launchBaselineTypes[0] || 'direct-vllm',
                    baseline_types: launchBaselineTypes,
                    preserve_deployment: false,
                    benchmark: workload.benchmark,
                });
            }
            if (onPublished) onPublished({ artifacts: savedArtifacts, plans, advance });
            else sendWorkloadsToEvaluate(plans, savedArtifacts[0], onNavigate);
        } catch (error) {
            setPublishError(error.message || 'Could not publish configuration');
        } finally {
            setPublishing(false);
        }
    };

    const uploadConfiguration = async (event) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        setUploadingConfiguration(true);
        setUploadError('');
        setProgress('Importing configuration YAML…');
        try {
            if (modelSource === 'auto-cache' && modelCacheValidation.state !== 'ready') {
                throw new Error(modelCacheValidation.message || 'Select a Model Cache storage volume that has this model ready before uploading a configuration');
            }
            const renderedManifest = await file.text();
            if (!renderedManifest.trim()) throw new Error('The selected YAML file is empty');
            const targetCluster = await requireSelectedCluster();
            const isPd = selection.guide === 'pd-disaggregation';
            const uploadPlan = await planGuideDeployment(
                planningRequest(targetCluster, Number(replicas), Number(tensorParallelSize), Number(prefillReplicas), Number(prefillTensorParallelSize)),
            );
            if (uploadPlan.validation?.status === 'invalid' || uploadPlan.validation?.errors?.length) {
                throw new Error((uploadPlan.validation.errors || []).join('; '));
            }
            const candidateConfig = {
                schema_version: '1.0',
                type: isPd ? 'pd' : 'baseline',
                candidate_source: { name: 'uploaded-yaml' },
                target: { model: model.trim(), cluster_id: targetCluster.serverId, cluster_name: targetCluster.name },
                serving: { replicas: Number(replicas), tensor_parallel_size: Number(tensorParallelSize), max_model_len: Number(maxModelLen) },
                prefill: isPd ? { replicas: Number(prefillReplicas), tensor_parallel_size: Number(prefillTensorParallelSize) } : null,
                decode: { replicas: Number(replicas), tensor_parallel_size: Number(tensorParallelSize), max_model_len: Number(maxModelLen), max_num_seqs: Number(maxNumSeqs) },
                runtime: {
                    image, imageMode, buildSourceUrl, modelSource, modelServer: selection.modelServer,
                    mountPath: modelSource === 'huggingface' ? '' : modelPath.trim(),
                    storageVolumeId: modelSource === 'auto-cache' ? modelCacheVolumeId : '',
                },
            };
            const rendered = await renderConfiguration(candidateConfig, {
                guide_ref: selection.guide,
                template_ref: `upload/${file.name}`,
                guide_source: { ...uploadPlan.source, files: [file.name] },
                rendered_manifest: renderedManifest,
                cluster_ref: { id: targetCluster.serverId, name: targetCluster.name, session_id: targetCluster.sessionId, connection: targetCluster.transport },
                deployment: uploadPlan.deployment,
                modelSecret: { mode: 'none' },
            });
            const saved = await saveConfiguration(rendered.deployable_configuration, file.name);
            const plans = [{
                id: `${slug(selection.guide)}-uploaded`,
                configuration_artifact_id: saved.artifact.artifact_id,
                include_baseline: launchBaselineTypes.length > 0,
                baseline_type: launchBaselineTypes[0] || 'direct-vllm',
                baseline_types: launchBaselineTypes,
                preserve_deployment: false,
                benchmark: defaultBenchmark(selection.guide),
            }];
            if (onPublished) onPublished({ artifacts: [saved.artifact], plans });
            else sendWorkloadsToEvaluate(plans, saved.artifact, onNavigate);
        } catch (error) {
            setUploadError(error.message || 'Could not import the configuration YAML');
        } finally {
            setUploadingConfiguration(false);
        }
    };

    const sendGuideToEvaluate = (advance = false) => {
        const isPd = selection.guide === 'pd-disaggregation';
        const reps = Number(replicas);
        const tp = Number(tensorParallelSize);
        const workload = {
            id: `${slug(selection.guide)}-${Date.now().toString(36)}`,
            guide: selection.guide,
            guide_variant: ['pd-disaggregation', 'tiered-prefix-cache'].includes(selection.guide) ? guideVariant : '',
            model: model.trim(),
            mount_path: '',
            replicas: reps,
            tensor_parallel_size: tp,
            prefill_replicas: isPd ? Number(prefillReplicas) : null,
            prefill_tensor_parallel_size: isPd ? Number(prefillTensorParallelSize) : null,
            decode_replicas: isPd ? reps : null,
            decode_tensor_parallel_size: isPd ? tp : null,
            include_baseline: true,
            custom_parameters: JSON.parse(customParametersText || '[]'),
            benchmark: defaultBenchmark(selection.guide),
        };
        publishWorkload(workload, 'manual', advance === true);
    };

    const usePdReportPreset = () => {
        // Apply the report's topology ratios to the currently selected model.
        const tp = liveModelAdvice?.recommendedTp || Number(tensorParallelSize) || 1;
        setGuideVariant('vllm');
        setPrefillReplicas(1);
        setReplicas(1);
        setPrefillTensorParallelSize(tp);
        setTensorParallelSize(tp);
        // Preserve the report's four P:D ratios; capacity validation checks each one.
        setPdTopologyVariants('1:1,2:2,1:3,3:1');
        setPrefillReplicaVariants('1');
        setReplicaVariants('1');
        setPrefillTensorParallelVariants(String(tp));
        setTensorParallelVariants(String(tp));
        setMaxModelLen(20480);
        setMaxNumSeqs(128);
        setGpuMemoryUtilization(0.89);
        setBlockSize(64);
        setMaxNumBatchedTokens(2048);
        setCustomParametersText('[]');
        setPlanResult(null);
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
        const workload = { model: model.trim(), isl: 1024, osl: 256 };
        const searchConfig = {
            aicSystemName: aicSystem.trim(),
            aicBackendName: aicBackend,
            aicDatabaseMode: 'SILICON',
            totalGpus: availableGpus,
        };
        try {
            const support = await checkAicSupport(workload, searchConfig);
            if ((pdOnly || pdRecommendation || selection.guide === 'pd-disaggregation') && support.disagg_supported === false) {
                throw new Error(support.reason || `AIC does not support P/D serving for ${model.trim()} on ${aicSystem}.`);
            }
            const candidates = await searchAicCandidates(workload, ['aic'], searchConfig, null);
            const requirePd = pdOnly || pdRecommendation || selection.guide === 'pd-disaggregation';
            const matchingCandidates = requirePd ? candidates.filter((candidate) => candidate.topologyMode === 'disagg') : candidates;
            if (requirePd && candidates.length && !matchingCandidates.length) {
                const minimum = liveModelAdvice?.recommendedTp ? liveModelAdvice.recommendedTp * 2 : null;
                throw new Error(`AIC found only aggregated topologies within the ${availableGpus}-accelerator budget.${minimum ? ` This model needs at least approximately ${minimum} accelerators for one prefill and one decode replica at TP ${liveModelAdvice.recommendedTp}.` : ''}`);
            }
            setAicCandidates(matchingCandidates);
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
        setSelection({ guide: guide.id, accelerator: accelerator.id, modelServer: sharedContext?.modelServer?.toLowerCase() || modelServer.id });
        setPrefillReplicas(isPd ? candidate.prefillReplicas || 1 : 1);
        setPrefillTensorParallelSize(isPd ? candidate.prefillTp || 1 : 1);
        setReplicas(candidate.decodeReplicas || 1);
        setTensorParallelSize(candidate.decodeTp || 1);
        setReplicaVariants(String(candidate.decodeReplicas || 1));
        setTensorParallelVariants(String(candidate.decodeTp || 1));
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
                    <h1 className="mt-1 text-2xl font-semibold">{embedded ? "Configuration editor" : "Configuration"}</h1>
                    <p className="mt-2 text-sm text-slate-400">
                        Build a deployable configuration from an llm-d guide template, or let AIC predict a topology,{' '}
                        {embedded ? 'then save it to this task.' : 'then send the parameters to Evaluate.'}
                    </p>
                </div>
                <button type="button" disabled={operationBusy} onClick={returnFromConfiguration} aria-label="Close configuration" title="Close" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 text-slate-400 hover:border-slate-500 hover:bg-slate-800 hover:text-white">
                    <X className="h-4 w-4" />
                </button>
            </header>

            {publishError && (
                <div className="flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                    <AlertTriangle className="h-4 w-4" /> {publishError}
                </div>
            )}

            <section id="configuration-cluster" className="border border-slate-800 bg-slate-950/40 p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <h2 className="text-sm font-semibold">Target cluster</h2>
                        <p className="mt-1 text-[11px] text-slate-500">Created clusters are loaded from the Cluster API. Selecting one activates its deployment session.</p>
                    </div>
                    <div className="flex gap-2">
                        <button type="button" onClick={() => setClusterReloadToken((value) => value + 1)} disabled={clustersLoading} className="border border-slate-700 px-3 py-1.5 text-xs text-slate-300 disabled:opacity-50">Refresh</button>
                        <button type="button" onClick={() => onNavigate('clusters')} className="border border-slate-700 px-3 py-1.5 text-xs text-slate-300">Manage clusters</button>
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
                    <div className="mt-3 border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">No created clusters are available. Create one in Cluster first.</div>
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

            <div id="configuration-model" className="grid gap-3 border border-slate-800 bg-slate-950/40 p-4 sm:grid-cols-2">
                <div className="sm:col-span-2">
                    <span className={labelClass}>Model source</span>
                    <select className={inputClass} value={modelSource} onChange={(event) => setModelSource(event.target.value)}>
                        <option value="auto-cache">Shared Hugging Face cache first; download if missing</option>
                        <option value="shared-path">Exact model folder on Kubernetes worker nodes</option>
                        <option value="huggingface">Always resolve from Hugging Face</option>
                    </select>
                </div>
                <div className="sm:col-span-2">
                    <span className={labelClass}>{modelSource === 'shared-path' ? 'Served model name' : 'Model ID'}</span>
                    <input className={inputClass} value={model} placeholder="Organization/model-name"
                        onChange={(event) => setModel(event.target.value)} />
                </div>
                <div className="sm:col-span-2">
                    <span className={labelClass}>Deployment name</span>
                    <input className={inputClass} value={deploymentName} placeholder="Optional display name"
                        onChange={(event) => setDeploymentName(event.target.value)} />
                </div>
                {modelSource === 'shared-path' && <div className="sm:col-span-2">
                    <span className={labelClass}>Exact shared model folder</span>
                    <input className={inputClass} value={modelPath} placeholder="/shared/models/Qwen3-32B" onChange={(event) => setModelPath(event.target.value)} />
                    <p className="mt-1 text-[10px] text-amber-300">This absolute path must contain a complete model on every eligible worker node. It is mounted read-only at /model-cache; no download is performed.</p>
                </div>}
                {modelSource === 'auto-cache' && <div className="sm:col-span-2">
                    <span className={labelClass}>Model cache storage</span>
                    <StorageVolumeSelect
                        className="mt-1"
                        value={modelCacheVolumeId}
                        onChange={setModelCacheVolumeId}
                        volumes={modelCacheVolumes}
                        loading={modelCacheVolumesLoading}
                        disabled={!modelCacheVolumes.length}
                        placeholder="Select Model Cache storage"
                        emptyLabel={modelCacheVolumesLoading ? 'Loading storage volumes...' : 'No Model Cache storage volume registered for this cluster'}
                        optionDetail={(volume) => `${volume.kind}: ${volume.localDisk?.hostPath || (volume.nfs ? `${volume.nfs.server}:${volume.nfs.path}` : volume.dynamicPvc ? volume.dynamicPvc.storageClass : volume.id)}`}
                    />
                    {modelCacheVolumesError && <p className="mt-1 text-[10px] text-rose-400">{modelCacheVolumesError}</p>}
                    {modelCacheEntriesError && <p className="mt-1 text-[10px] text-rose-400">{modelCacheEntriesError}</p>}
                    {modelCacheValidation.state === 'loading' && (
                        <p className="mt-1 text-[10px] text-slate-500">Checking whether this model is cached…</p>
                    )}
                    {modelCacheValidation.state === 'missing' && (
                        <p className="mt-1 text-[10px] text-rose-400">
                            {modelCacheValidation.message} <button type="button" className="underline" onClick={() => onNavigate?.('model-cache')}>Open Model Cache</button>
                        </p>
                    )}
                    {modelCacheValidation.state === 'no-volume' && !modelCacheVolumesLoading && (
                        <p className="mt-1 text-[10px] text-rose-400">{modelCacheValidation.message}</p>
                    )}
                </div>}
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
                {modelSource !== 'shared-path' && <p className="sm:col-span-2 text-[10px] text-slate-500">Public models need no credential. If a private or gated model cannot be downloaded, enter its Hugging Face token on the failed deployment and retry.</p>}
            </div>

            <div className="space-y-4">
                    <section className="border border-slate-800 bg-slate-950/40 p-4">
                        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
                            <div><h2 className="text-sm font-semibold">Configuration source</h2><p className="mt-1 text-[10px] text-slate-500">Create from an llm-d Guide or import an existing Kubernetes configuration YAML.</p></div>
                            <label className={`inline-flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-xs font-semibold transition ${uploadingConfiguration ? 'pointer-events-none border-slate-700 text-slate-500' : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200 hover:border-cyan-400 hover:bg-cyan-500/15'}`}>
                                {uploadingConfiguration ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}{uploadingConfiguration ? 'Importing…' : 'Upload configuration YAML'}
                                <input type="file" accept=".yaml,.yml,text/yaml,application/yaml" className="hidden" onChange={uploadConfiguration} disabled={operationBusy} />
                            </label>
                        </div>
                        {uploadError && <div className="mb-3 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200"><AlertTriangle className="h-4 w-4 shrink-0" />{uploadError}</div>}
                        <fieldset disabled={operationBusy} className="min-w-0 border-0 p-0">
                        <h3 className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-400">Guide template</h3>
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
                                    <select disabled={Boolean(sharedContext)} className={inputClass} value={selection.modelServer} onChange={(event) => setSelection((current) => ({ ...current, modelServer: event.target.value }))}>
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
                                <input type="number" min="1" className={inputClass} value={prefillReplicas} onChange={(event) => { setPrefillReplicas(event.target.value); setPrefillReplicaVariants(event.target.value); }} />
                            </div>
                            <div>
                                <span className={labelClass}>Prefill tensor parallel size</span>
                                <input type="number" min="1" className={inputClass} value={prefillTensorParallelSize} onChange={(event) => { setPrefillTensorParallelSize(event.target.value); setPrefillTensorParallelVariants(event.target.value); }} />
                            </div></>}
                            <div>
                                <span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode replicas' : 'Replicas'}</span>
                                <input type="number" min="1" className={inputClass} value={replicas} onChange={(event) => { setReplicas(event.target.value); setReplicaVariants(event.target.value); }} />
                            </div>
                            <div>
                                <span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode tensor parallel size' : 'Tensor parallel size'}</span>
                                <input type="number" min="1" className={inputClass} value={tensorParallelSize} onChange={(event) => { setTensorParallelSize(event.target.value); setTensorParallelVariants(event.target.value); }} />
                            </div>
                        </div>
                        {liveModelAdvice && <div className={`mt-3 border p-3 ${Number(tensorParallelSize) < liveModelAdvice.recommendedTp || (selection.guide === 'pd-disaggregation' && Number(prefillTensorParallelSize) < liveModelAdvice.recommendedTp) || liveModelAdvice.maxReplicas === 0 ? 'border-red-500/35 bg-red-500/10' : 'border-emerald-500/30 bg-emerald-500/5'}`}>
                            <div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-xs font-semibold text-slate-100">Live model capacity estimate</p><p className="mt-1 text-[10px] leading-4 text-slate-400">{liveModelAdvice.parametersBillions}B model ≈ {liveModelAdvice.estimatedWeightMemoryGiB} GiB BF16/FP16 footprint · B60 {liveModelAdvice.acceleratorMemoryGiB} GiB/card · recommendation TP ≥ {liveModelAdvice.recommendedTp}{selection.guide === 'pd-disaggregation' ? ` · one P/D pair needs at least ${liveModelAdvice.recommendedTp * 2} accelerators` : liveModelAdvice.maxReplicas != null ? ` · up to ${liveModelAdvice.maxReplicas} replica(s) with the current Prism XPU budget` : ''}.</p></div>{(Number(tensorParallelSize) < liveModelAdvice.recommendedTp || (selection.guide === 'pd-disaggregation' && Number(prefillTensorParallelSize) < liveModelAdvice.recommendedTp)) && <button type="button" onClick={() => { const nextReplicas = Math.max(1, Math.min(Number(replicas), liveModelAdvice.maxReplicas || 1)); setReplicas(nextReplicas); setReplicaVariants(String(nextReplicas)); setTensorParallelSize(liveModelAdvice.recommendedTp); setTensorParallelVariants(String(liveModelAdvice.recommendedTp)); if (selection.guide === 'pd-disaggregation') setPrefillTensorParallelSize(liveModelAdvice.recommendedTp); }} className="border border-cyan-500 px-3 py-1.5 text-[10px] font-semibold text-cyan-200">Use {selection.guide === 'pd-disaggregation' ? `P TP ${liveModelAdvice.recommendedTp} · D TP ${liveModelAdvice.recommendedTp}` : `${Math.max(1, Math.min(Number(replicas), liveModelAdvice.maxReplicas || 1))} replica × TP ${liveModelAdvice.recommendedTp}`}</button>}</div>
                            <p className="mt-2 text-[9px] text-slate-500">Preliminary estimate. Generate performs authoritative checks against the selected Guide manifest and live cluster resources.</p>
                        </div>}
                        <details className="group mt-4 overflow-hidden rounded-xl border border-slate-700/80 bg-gradient-to-br from-slate-900/90 to-slate-950/80 shadow-lg open:border-cyan-500/30">
                            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 transition hover:bg-slate-800/50"><span><span className="block text-xs font-semibold text-slate-100">Advanced settings</span><span className="mt-0.5 block text-[9px] text-slate-500">Topology sweeps, runtime batching, vLLM memory, variants, and custom parameters</span></span><ChevronRight className="h-4 w-4 text-slate-500 transition-transform group-open:rotate-90 group-open:text-cyan-300" /></summary>
                            <div className="space-y-5 border-t border-slate-800 px-4 py-4">
                            <section>
                            <div className="flex items-center justify-between gap-3"><div><h4 className="text-[11px] font-semibold uppercase tracking-wider text-cyan-300">Topology sweep</h4><p className="mt-1 text-[10px] text-slate-500">Generate up to 16 independent configuration variants.</p></div>{selection.guide === 'pd-disaggregation' && <button type="button" onClick={usePdReportPreset} className="rounded-md border border-violet-500/40 bg-violet-500/10 px-2 py-1 text-[9px] font-semibold text-violet-200">Use P/D topology preset</button>}</div>
                            <p className="mt-1 text-[10px] text-slate-500">Leave one value in each field for a normal deployment. Multiple comma-separated values generate independent configurations and one Evaluate task runs them sequentially; maximum 16 combinations.</p>
                            {selection.guide === 'pd-disaggregation' && <p className="mt-1 text-[10px] text-violet-300">Model: {model} · Prefill TP {prefillTensorParallelSize} · Decode TP {tensorParallelSize} · Max model length {Number(maxModelLen).toLocaleString()}. The topology preset keeps your selected model.</p>}
                            <div className="mt-2 grid gap-3 md:grid-cols-2">
                                {selection.guide === 'pd-disaggregation' && <>
                                    <label className="md:col-span-2"><span className={labelClass}>Explicit P:D topology list (overrides Cartesian replica variants)</span><input className={inputClass} value={pdTopologyVariants} placeholder="1:1,2:2,1:3,3:1" onChange={(event) => setPdTopologyVariants(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">Use P:D replica pairs for an exact topology suite. The whitepaper preset generates 1P1D, 2P2D, 1P3D and 3P1D.</span></label>
                                    <label><span className={labelClass}>Prefill replica variants</span><input className={inputClass} value={prefillReplicaVariants} placeholder="1,2,3" onChange={(event) => setPrefillReplicaVariants(event.target.value)} /></label>
                                    <label><span className={labelClass}>Prefill TP variants</span><input className={inputClass} value={prefillTensorParallelVariants} placeholder="4" onChange={(event) => setPrefillTensorParallelVariants(event.target.value)} /></label>
                                </>}
                                <label><span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode replica variants' : 'Replica variants'}</span><input className={inputClass} value={replicaVariants} placeholder="1,2,3" onChange={(event) => setReplicaVariants(event.target.value)} /></label>
                                <label><span className={labelClass}>{selection.guide === 'pd-disaggregation' ? 'Decode TP variants' : 'TP variants'}</span><input className={inputClass} value={tensorParallelVariants} placeholder="4" onChange={(event) => setTensorParallelVariants(event.target.value)} /></label>
                            </div>
                            </section>
                            <section className="border-t border-slate-800 pt-4">
                            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-violet-300">Runtime batching</h4>
                            <p className="mt-1 text-[10px] text-slate-500">These values are written into the generated model-server YAML and used as defaults for comparison Guides.</p>
                            <div className="mt-2 grid gap-3 md:grid-cols-2">
                                <label><span className={labelClass}>Block size</span><input type="number" min="1" className={inputClass} value={blockSize} onChange={(event) => setBlockSize(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">vLLM --block-size. Scaled P/D preset: 64.</span></label>
                                <label><span className={labelClass}>Maximum batched tokens</span><input type="number" min="1" className={inputClass} value={maxNumBatchedTokens} onChange={(event) => setMaxNumBatchedTokens(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">vLLM --max-num-batched-tokens. Scaled P/D preset: 2048.</span></label>
                            </div>
                            </section>
                            <section className="border-t border-slate-800 pt-4">
                            <h4 className="text-[11px] font-semibold uppercase tracking-wider text-emerald-300">vLLM tuning</h4>
                            <p className="mt-2 text-[10px] text-slate-500">These parameters affect memory capacity and latency/throughput. The same values are applied to selected baselines for fair comparison.</p>
                            <div className="mt-3 grid gap-3 md:grid-cols-3">
                                <label><span className={labelClass}>Maximum model length</span><input type="number" min="1" className={inputClass} value={maxModelLen} onChange={(event) => setMaxModelLen(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">Higher values reserve more KV cache.</span></label>
                                <label><span className={labelClass}>Maximum concurrent sequences</span><input type="number" min="1" className={inputClass} value={maxNumSeqs} onChange={(event) => setMaxNumSeqs(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">Higher values can improve throughput but consume more memory.</span></label>
                                <label><span className={labelClass}>GPU/XPU memory utilization</span><input type="number" min="0.1" max="1" step="0.01" className={inputClass} value={gpuMemoryUtilization} onChange={(event) => setGpuMemoryUtilization(event.target.value)} /><span className="mt-1 block text-[9px] text-slate-500">Fraction of device memory vLLM may use.</span></label>
                            </div>
                            {selection.guide === 'pd-disaggregation' && <div className="mt-3 grid gap-3 md:grid-cols-2">
                                <label><span className={labelClass}>P/D Guide variant</span><select className={inputClass} value={guideVariant} onChange={(event) => setGuideVariant(event.target.value)}><option value="vllm">vLLM (XPU)</option><option value="vllm-rdma">vLLM + RDMA overlay</option></select><span className="mt-1 block text-[9px] text-slate-500">The upstream RDMA overlay is one NIC per Pod. Use additional manifest patches only for the whitepaper's custom dual-rail topology.</span></label>
                                <label className="md:col-span-2"><span className={labelClass}>Additional custom parameters (JSON array)</span><textarea rows={7} className={`${inputClass} h-auto py-2 font-mono`} value={customParametersText} onChange={(event) => setCustomParametersText(event.target.value)} placeholder='[{"target":"both","kind":"environment","name":"UCX_MEMTYPE_CACHE","value":"n"}]' /><span className="mt-1 block text-[9px] text-slate-500">Optional parameters beyond the explicit controls above. Target: prefill/decode/both; kind: argument/environment.</span></label>
                            </div>}
                            {selection.guide === 'tiered-prefix-cache' && <div className="mt-3 grid gap-3 md:grid-cols-2">
                                <label><span className={labelClass}>Tiered-prefix-cache variant</span><select className={inputClass} value={guideVariant} onChange={(event) => setGuideVariant(event.target.value)}>{guideVariants.map((variant) => <option key={variant} value={variant}>{variant === 'base' ? 'HBM-only baseline' : variant === 'native/cpu/base' ? 'Native OffloadingConnector · CPU 100 GiB' : variant === 'lmcache-connector/cpu/base' ? 'LMCacheConnector · CPU 20 GiB' : variant}</option>)}</select><span className="mt-1 block text-[9px] text-slate-500">Create separate base and offload artifacts, then select both in one Evaluation for a direct pairwise comparison.</span></label>
                                <div className="border border-slate-800 p-3 text-[10px] text-slate-500"><p className="font-semibold text-slate-300">Reproduction mapping</p><p className="mt-1">Qwen3-32B report: base vs native/cpu/base, 1 replica × TP4.</p><p className="mt-1">LMCache path is a separate Qwen3-8B × TP1 experiment; do not compare it directly with the 32B native run.</p></div>
                            </div>}
                            </section>
                            </div>
                        </details>
                        {embedded && modelSource === 'auto-cache' && modelCacheValidation.state !== 'ready' && <p className="mt-3 text-xs text-amber-300">{modelCacheValidation.state === 'loading' ? 'Checking model cache…' : modelCacheValidation.message || 'Select a ready model cache in Evaluation Setup.'}</p>}
                        {embedded && !catalogLoading && !selectedModelServer && <p className="mt-3 text-xs text-amber-300">This Guide does not support the runtime selected in Setup. Choose another Guide or edit Setup.</p>}
                        {configurationInputErrors.length > 0 && <div className="mt-3 border border-red-500/35 bg-red-500/10 p-3"><p className="text-xs font-semibold text-red-200">Configuration cannot be generated</p>{configurationInputErrors.map((error) => <p key={error} className="mt-1 text-[10px] text-red-300">• {error}</p>)}</div>}
                        {selection.guide === 'pd-disaggregation' && <div className="mt-4 border border-violet-500/30 bg-violet-500/5 p-3">
                            <div className="flex items-center justify-between gap-3"><div><p className="text-xs text-violet-200">AIC P/D recommendation</p><p className="mt-1 text-[10px] text-slate-500">AIC constrains the topology to the XPU cards allowed for this Prism instance.</p><p className="mt-1 text-[10px] text-violet-300">{clusterHardwareLoading ? 'Checking cluster XPU capacity…' : clusterHardware ? `${clusterHardware.usableGpuCount ?? clusterHardware.availableGpuCount} currently available · ${clusterHardware.configuredGpuLimit != null ? `${clusterHardware.configuredGpuLimit} in configured scope` : 'no device limit configured'} · ${clusterHardware.gpuCount} physical total` : 'Select a ready cluster to check XPU capacity.'}</p></div><button type="button" disabled={aicLoading || clusterHardwareLoading || !connectedCluster || Number(clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? 0) < 1 || !model.trim()} onClick={() => { setPdRecommendation(true); runAic(true); }} className="inline-flex items-center gap-2 border border-violet-500 px-3 py-2 text-xs text-violet-200 disabled:opacity-40">{aicLoading || clusterHardwareLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <WandSparkles className="h-4 w-4" />}Use AIC for PD</button></div>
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
                        {!embedded && <div className="mt-4 flex justify-end">
                            <button type="button" disabled={!canGenerate || planning}
                                onClick={generate}
                                className="inline-flex h-9 items-center gap-2 border border-cyan-500 bg-cyan-500/10 px-3 text-xs text-cyan-200 disabled:opacity-40">
                                {planning ? <Loader2 className="h-4 w-4 animate-spin" /> : <WandSparkles className="h-4 w-4" />}
                                Generate
                            </button>
                        </div>}
                        </fieldset>
                    </section>

                    {planError && (
                        <div className="flex items-center gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                            <AlertTriangle className="h-4 w-4" /> {planError}
                        </div>
                    )}

                    {!embedded && planResult && (
                        <section className="border border-slate-800 bg-slate-950/40 p-4">
                            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                <h2 className="text-sm font-semibold">Generated deployable configuration</h2>
                                <span className={`border px-2 py-0.5 text-[10px] ${validation.status === 'invalid' ? 'border-red-500/40 text-red-300' : validation.status === 'warnings' ? 'border-amber-500/40 text-amber-300' : 'border-emerald-500/40 text-emerald-300'}`}>
                                    {planResult.status || validation.status || 'planned'}
                                </span>
                            </div>
                            <div className="mb-3 grid grid-cols-2 gap-2 text-xs md:grid-cols-3 lg:grid-cols-6">
                                <div><span className="block text-slate-600">Selected accelerator</span><span className="text-slate-300">{String(planResult.source?.accelerator || selection.accelerator).toUpperCase()} · {summary.availableAccelerators ?? planResult.machineProfile?.accelerator?.count ?? 0} available{planResult.machineProfile?.accelerator?.model ? ` · ${planResult.machineProfile.accelerator.model}` : ''}</span></div>
                                <div><span className="block text-slate-600">Replicas</span><span className="text-slate-300">{selection.guide === 'pd-disaggregation' ? `P ${summary.plannedReplicasByRole?.prefill ?? prefillReplicas} · D ${summary.plannedReplicasByRole?.decode ?? replicas}` : `${summary.guideReplicas ?? '—'} → ${summary.plannedReplicas ?? '—'}${summary.maxRecommendedReplicas != null ? ` · max ${summary.maxRecommendedReplicas}` : ''}`}</span></div>
                                <div><span className="block text-slate-600">Tensor parallel</span><span className="text-slate-300">{selection.guide === 'pd-disaggregation' ? `P TP ${summary.tensorParallelSizeByRole?.prefill ?? prefillTensorParallelSize} · D TP ${summary.tensorParallelSizeByRole?.decode ?? tensorParallelSize}` : `TP ${summary.tensorParallelSize ?? tensorParallelSize}`}</span></div>
                                <div><span className="block text-slate-600">Recommended TP</span><span className={summary.recommendedTensorParallelSize > Number(tensorParallelSize) ? 'text-red-300' : 'text-emerald-300'}>{summary.recommendedTensorParallelSize ? `TP ≥ ${summary.recommendedTensorParallelSize}` : 'Unknown'}</span></div>
                                <div><span className="block text-slate-600">Estimated model footprint</span><span className="text-slate-300">{summary.modelEstimate?.estimatedWeightMemoryGiB ? `${summary.modelEstimate.estimatedWeightMemoryGiB} GiB` : 'Unknown'}</span></div>
                                <div><span className="block text-slate-600">Requested accelerators</span><span className={summary.requestedAccelerators > summary.availableAccelerators ? 'text-red-300' : 'text-slate-300'}>{summary.requestedAccelerators ?? '—'} / {summary.availableAccelerators ?? '—'}</span></div>
                            </div>
                            {(validation.errors || []).map((error) => <p key={error} className="mb-1 text-xs text-red-300">Error: {error}</p>)}
                            {(validation.warnings || []).map((warning) => <p key={warning} className="mb-1 text-xs text-amber-300">Warning: {warning}</p>)}
                            {summary.recommendedTensorParallelSize && (summary.recommendedTensorParallelSize > Number(tensorParallelSize) || (selection.guide === 'pd-disaggregation' && summary.recommendedTensorParallelSize > Number(prefillTensorParallelSize))) && <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border border-cyan-500/30 bg-cyan-500/5 p-3"><p className="text-xs text-cyan-100">Recommended topology for this model and current Prism XPU budget: {selection.guide === 'pd-disaggregation' ? `P TP ${summary.recommendedTensorParallelSize} · D TP ${summary.recommendedTensorParallelSize}` : `${Math.max(1, Math.min(Number(replicas), summary.maxRecommendedReplicas || 1))} replica × TP ${summary.recommendedTensorParallelSize}`}.</p><button type="button" onClick={() => { const nextReplicas = Math.max(1, Math.min(Number(replicas), summary.maxRecommendedReplicas || 1)); setReplicas(nextReplicas); setReplicaVariants(String(nextReplicas)); setTensorParallelSize(summary.recommendedTensorParallelSize); setTensorParallelVariants(String(summary.recommendedTensorParallelSize)); if (selection.guide === 'pd-disaggregation') setPrefillTensorParallelSize(summary.recommendedTensorParallelSize); setPlanResult(null); }} className="border border-cyan-500 px-3 py-1.5 text-[10px] font-semibold text-cyan-200">Apply recommendation</button></div>}
                            <div className="mt-3">
                                <div className="mb-1 flex items-center gap-2 text-[11px] text-slate-400">
                                    <FileCode className="h-3.5 w-3.5" /> Deployment configuration preview (published artifact is the deployment source)
                                </div>
                                <textarea readOnly value={planResult.plannedDeployment?.content || ''} rows={18} spellCheck={false}
                                    className="w-full resize-y border border-slate-800 bg-slate-950 p-3 font-mono text-[10px] leading-relaxed text-slate-300 outline-none" />
                            </div>
                            <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
                                <button type="button" disabled={validation.status === 'invalid' || publishing} onClick={sendGuideToEvaluate}
                                    className="inline-flex h-9 items-center gap-2 border border-emerald-500 bg-emerald-500/10 px-3 text-xs text-emerald-200 disabled:opacity-40">
                                    {publishing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} {embedded ? 'Save configuration' : 'Publish and return to Evaluate'}
                                </button>
                            </div>
                        </section>
                    )}
                </div>

            {embedded && <footer className="sticky bottom-3 z-30 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-700 bg-slate-950/95 p-3 shadow-xl backdrop-blur">
                <div className="min-w-0 flex-1" role="status" aria-live="polite">
                    {operationBusy && <><p className="flex items-center gap-2 text-xs text-cyan-200"><Loader2 className="h-3.5 w-3.5 animate-spin" />{progress || 'Generating deployable YAML…'} <span className="text-slate-500">{elapsedSeconds}s</span></p>{elapsedSeconds >= 15 && <p className="mt-1 text-[10px] text-slate-400">Still working. The Guide source and cluster checks may take a moment.</p>}</>}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    <button type="button" disabled={!canGenerate || operationBusy} onClick={generate} className="rounded-lg border border-cyan-500/50 px-3 py-2 text-xs text-cyan-200 hover:bg-cyan-500/10 disabled:opacity-40">Generate YAML</button>


                </div>
            </footer>}
            {embedded && planResult && <details className="rounded-lg border border-slate-800 p-3" open>
                <summary className="cursor-pointer text-xs text-cyan-300">Generated YAML</summary>
                <p className="mt-2 text-[10px] text-slate-500">Deployment and runtime checks happen when you start Evaluation.</p>
                {(validation.errors || []).map((error) => <p key={error} className="mt-2 text-xs text-rose-300">{error}</p>)}
                {(validation.warnings || []).map((warning) => <p key={warning} className="mt-2 text-xs text-amber-300">{warning}</p>)}
                <textarea aria-label="Generated YAML" value={generatedYaml || planResult.plannedDeployment?.content || ''} onChange={(event) => setGeneratedYaml(event.target.value)} rows={12} spellCheck={false} className="mt-3 w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-[10px] text-slate-300 outline-none focus:border-cyan-500" />
            </details>}
            {embedded && planResult?.plannedDeployment?.content && <div className="flex justify-end gap-2">
                <button type="button" disabled={validation.status === 'invalid' || publishing} onClick={() => sendGuideToEvaluate(false)} className="inline-flex h-9 items-center rounded-lg border border-slate-700 px-4 text-xs text-slate-200 hover:border-cyan-500/50 disabled:opacity-40">Save &amp; add another</button>
                <button type="button" disabled={validation.status === 'invalid' || publishing} onClick={() => sendGuideToEvaluate(true)} className="inline-flex h-9 items-center gap-1 rounded-lg bg-cyan-400 px-4 text-xs font-semibold text-slate-950 hover:bg-cyan-300 disabled:opacity-40">
                    {publishing ? <Loader2 className="h-4 w-4 animate-spin" /> : null}Next<ChevronRight className="h-3.5 w-3.5" />
                </button>
            </div>}

            <div className="flex justify-end border border-slate-800 bg-slate-900/40 px-4 py-3 text-xs text-slate-500">
                <button onClick={() => onNavigate('optimization-evaluate')} className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200">
                    Open Evaluate <ChevronRight className="h-3 w-3" />
                </button>
            </div>
        </section>
    );
}
