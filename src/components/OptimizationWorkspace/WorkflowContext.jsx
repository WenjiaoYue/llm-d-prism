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

// Shared state for the Deploy Workflow. Each pipeline stage is its own Prism
// page/tab, so the workflow state (workload, run status, mocked results) lives
// here in a provider mounted above the view switch and is persisted to
// localStorage — that way navigating between stage tabs keeps context.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
    MOCK_MODELS, MOCK_ACCELERATORS, CANDIDATE_SOURCES,
    searchCandidates, runBenchmark, runSimulation, computeTco, recommend,
} from './mockBackend';
import { checkOptimalBenchSupport, searchOptimalBenchCandidates } from './candidateBackend';
import { renderConfiguration, resolveConfigurations, saveConfiguration } from './configurationBackend';
import { loadGuideCatalog, planGuideDeployment } from './guidePlanningBackend';
import {
    deployRemote, getRemoteDeploymentStatus, getRemoteDeploymentLogs, teardownRemoteDeployment,
} from './remoteDeployBackend';
import { STAGES, WorkflowContext } from './workflowStore';

const STORAGE_KEY = 'prism_deploy_workflow_v5';

const DEFAULT_WORKLOAD = {
    model: MOCK_MODELS[1],
    accelerator: MOCK_ACCELERATORS[0],
    isl: 1024,
    osl: 256,
    concurrency: 64,
    ttftMs: 500,
    tpotMs: 25,
};

const isValidWorkload = (value) => Boolean(value.model?.trim() && value.accelerator
    && Number(value.isl) > 0 && Number(value.osl) > 0 && Number(value.concurrency) > 0);

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const SOURCE_API_NAMES = {
    aic: 'aic',
    baseline: 'baseline_search',
    pd: 'pd_search',
    epd: 'epd_search',
    'tiered-cache': 'tiered_cache_search',
    historical: 'historical',
    manual: 'manual',
};

const sourcePayload = (candidate, workload, searchConfig) => {
    const type = candidate.topologyMode === 'agg' ? 'baseline'
        : candidate.topologyMode === 'disagg' ? 'pd'
            : candidate.topologyMode === 'tiered-cache' ? 'tiered_cache'
                : candidate.topologyMode || SOURCE_API_NAMES[candidate.source]?.replace('_search', '') || 'baseline';
    const payload = {
        type,
        model: workload.model,
        hardware: {
            accelerator_type: /b60|xpu|pvc|max_/i.test(searchConfig.aicSystemName) ? 'xpu' : 'cuda',
            accelerator_model: searchConfig.aicSystemName,
            accelerator_count: Number(searchConfig.totalGpus),
            aic_system_name: searchConfig.aicSystemName,
            aic_backend_name: searchConfig.aicBackendName,
        },
        max_model_len: Number(workload.isl) + Number(workload.osl),
        network: {
            protocol: 'HTTP',
            inference_pool: {
                target_port_number: 8000,
                selector: { 'llm-d.ai/inferenceServing': 'true' },
                extension_ref: { port_number: 9002, failure_mode: 'FailClose' },
            },
            http_route: {
                gateway_discovery: 'first_in_namespace',
                path_prefix: '/',
                request_timeout: '0s',
                backend_request_timeout: '0s',
            },
        },
        performance: candidate.predicted || undefined,
    };
    if (type === 'baseline' || type === 'tiered_cache') {
        payload.serving = { tp: candidate.decodeTp, replicas: candidate.decodeReplicas };
    } else {
        if (candidate.encodeTp) payload.encode = { tp: candidate.encodeTp, replicas: candidate.encodeReplicas };
        payload.prefill = { tp: candidate.prefillTp, replicas: candidate.prefillReplicas };
        payload.decode = { tp: candidate.decodeTp, replicas: candidate.decodeReplicas };
    }
    if (type === 'tiered_cache') payload.cache = { backend: 'tiered_prefix_cache', gpu_fraction: 0.8 };
    return payload;
};

const toConfigurationFile = (candidate, workload, searchConfig) => ({
    id: candidate.id,
    source: candidate.source,
    name: `${candidate.name.replace(/[^a-z0-9_.-]+/gi, '-')}.yaml`,
    inputMode: 'source_result',
    payloadText: JSON.stringify(sourcePayload(candidate, workload, searchConfig), null, 2),
    selected: true,
});

const toDeploymentCandidate = (result, rendered, saved, index) => {
    const config = result.candidate_config;
    const source = Object.entries(SOURCE_API_NAMES).find(([, value]) => value === config.candidate_source.name)?.[0]
        || config.candidate_source.name;
    const serving = config.serving || {};
    const prefill = config.prefill || {};
    const decode = config.decode || serving;
    const encode = config.encode || {};
    const totalGpus = (Number(serving.tensor_parallel_size || 0) * Number(serving.replicas || 0))
        + (Number(encode.tensor_parallel_size || 0) * Number(encode.replicas || 0))
        + (Number(prefill.tensor_parallel_size || 0) * Number(prefill.replicas || 0))
        + (Number(config.decode?.tensor_parallel_size || 0) * Number(config.decode?.replicas || 0));
    const sourceMeta = CANDIDATE_SOURCES.find((item) => item.id === source);
    return {
        id: result.configuration_id,
        name: saved.configuration_file.file_name || `configuration-${index + 1}`,
        source,
        sourceLabel: sourceMeta?.label || source,
        family: sourceMeta?.family || 'Existing / User',
        topologyMode: config.type,
        prefillTp: Number(prefill.tensor_parallel_size || 0),
        prefillReplicas: Number(prefill.replicas || 0),
        decodeTp: Number(decode.tensor_parallel_size || 1),
        decodeReplicas: Number(decode.replicas || 1),
        encodeTp: encode.tensor_parallel_size ? Number(encode.tensor_parallel_size) : null,
        encodeReplicas: encode.replicas ? Number(encode.replicas) : null,
        totalGpus,
        predicted: config.performance || null,
        confidence: null,
        deployable: result.validation.status !== 'invalid',
        validation: result.validation,
        candidateConfig: config,
        deployableConfiguration: rendered.deployable_configuration,
        configurationFile: saved.configuration_file,
    };
};

const loadPersisted = () => {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
};

export function WorkflowProvider({ children }) {
    const persisted = loadPersisted();

    const initialWorkload = persisted.workload || DEFAULT_WORKLOAD;
    const [workload, setWorkloadState] = useState(initialWorkload);
    const [status, setStatus] = useState({
        ...(persisted.status || {}),
        'define-workload': isValidWorkload(initialWorkload) ? 'done' : 'idle',
    });
    const [candidateSourceIds, setCandidateSourceIds] = useState(persisted.candidateSourceIds || []);
    const [candidateSearchConfig, setCandidateSearchConfig] = useState({
        totalGpus: 8, aicSystemName: 'b60', aicBackendName: 'vllm', aicDatabaseMode: 'SILICON',
        maxCandidatesPerMode: 3, ...(persisted.candidateSearchConfig || {}),
    });
    const [guideCatalog, setGuideCatalog] = useState(null);
    const [guideSelection, setGuideSelection] = useState({
        guide: 'optimized-baseline', accelerator: 'gpu', modelServer: 'vllm',
        ...(persisted.guideSelection || {}),
    });
    const [guidePlanningPhase, setGuidePlanningPhase] = useState('idle');
    const [guidePlanningError, setGuidePlanningError] = useState('');
    const [planningResult, setPlanningResult] = useState(persisted.planningResult || null);
    const [manualCandidate, setManualCandidate] = useState({
        inputMode: 'form', name: 'manual-pd-config', servingMode: 'disagg',
        tp: 1, pp: 1, replicas: 1, batchSize: 128,
        prefillTp: 1, prefillReplicas: 1, prefillBatchSize: 1,
        decodeTp: 1, decodeReplicas: 2, decodeBatchSize: 64,
        yamlText: '', yamlFilename: '', ...(persisted.manualCandidate || {}),
    });
    const [candidates, setCandidates] = useState(persisted.candidates || null);
    const [sourceConfigurations, setSourceConfigurations] = useState(persisted.sourceConfigurations || []);
    const [configurationPhase, setConfigurationPhase] = useState('idle');
    const configurationLoadId = useRef(0);
    const initialConfigurationLoadStarted = useRef(false);
    const [selectedCandidateIds, setSelectedCandidateIds] = useState(persisted.selectedCandidateIds || []);
    const [candidateSearchError, setCandidateSearchError] = useState('');
    const [candidateSupport, setCandidateSupport] = useState(null);
    const [candidateSupportError, setCandidateSupportError] = useState('');
    const [checkingCandidateSupport, setCheckingCandidateSupport] = useState(false);
    const [deployConfig, setDeployConfig] = useState({
        name: 'llm-d-service', namespace: 'llm-d-optimized', machineType: 'xeon6-xpu-8',
        gpusPerNode: 8, replicas: 2, ...(persisted.deployConfig || {}),
        cluster: 'remote-ssh', nodes: 1,
        accelerator: /^Intel Data Center GPU/.test(persisted.deployConfig?.accelerator || '')
            ? persisted.deployConfig.accelerator
            : 'Intel Data Center GPU Max 1550',
    });
    const [remoteTarget, setRemoteTarget] = useState(persisted.remoteTarget || {
        host: '', port: 22, username: '', authMethod: 'agent', keyPath: '', hostFingerprint: '', cards: ['0'],
    });
    const [deployments, setDeployments] = useState(persisted.deployments || []);
    const [activeDeploymentId, setActiveDeploymentId] = useState(persisted.activeDeploymentId || '');
    const [benchmarkRuns, setBenchmarkRuns] = useState(persisted.benchmarkRuns || []);
    const [simulationRuns, setSimulationRuns] = useState(persisted.simulationRuns || []);
    const [selectedBenchmarkIds, setSelectedBenchmarkIds] = useState(persisted.selectedBenchmarkIds || []);
    const [tco, setTco] = useState(persisted.tco || null);
    const [rec, setRec] = useState(persisted.rec || null);
    const [deployProgress, setDeployProgress] = useState(null);

    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({
                workload, status, candidateSourceIds, candidateSearchConfig, manualCandidate, sourceConfigurations, candidates, selectedCandidateIds,
                guideSelection, planningResult,
                deployConfig, remoteTarget, deployments, activeDeploymentId, benchmarkRuns, simulationRuns,
                selectedBenchmarkIds, tco, rec,
            }));
        } catch {
            // Ignore quota and serialization errors.
        }
    }, [workload, status, candidateSourceIds, candidateSearchConfig, manualCandidate, sourceConfigurations, candidates, selectedCandidateIds,
        guideSelection, planningResult,
        deployConfig, deployments, activeDeploymentId, benchmarkRuns, simulationRuns,
        selectedBenchmarkIds, tco, rec, remoteTarget]);

    const setStep = useCallback((id, s) => setStatus((prev) => ({ ...prev, [id]: s })), []);
    const setWorkload = useCallback((nextWorkload) => {
        setWorkloadState(nextWorkload);
        setStatus((previous) => ({
            ...previous,
            'define-workload': isValidWorkload(nextWorkload) ? 'done' : 'idle',
        }));
    }, []);
    const st = useCallback((id) => status[id] || 'idle', [status]);
    const sla = useMemo(() => ({ ttftMs: Number(workload.ttftMs), tpotMs: Number(workload.tpotMs) }), [workload]);

    const progressPct = useMemo(() => {
        const done = STAGES.filter((s) => status[s.id] === 'done').length;
        return Math.round((done / STAGES.length) * 100);
    }, [status]);

    useEffect(() => {
        let active = true;
        setGuidePlanningPhase('catalog');
        loadGuideCatalog()
            .then((catalog) => {
                if (!active) return;
                setGuideCatalog(catalog);
                const selectedGuide = catalog.guides?.find((item) => item.id === guideSelection.guide) || catalog.guides?.[0];
                const selectedAccelerator = selectedGuide?.accelerators.find((item) => item.id === guideSelection.accelerator) || selectedGuide?.accelerators[0];
                const selectedModelServer = selectedAccelerator?.modelServers.find((item) => item.id === guideSelection.modelServer) || selectedAccelerator?.modelServers[0];
                if (selectedGuide && selectedAccelerator && selectedModelServer) {
                    setGuideSelection({ guide: selectedGuide.id, accelerator: selectedAccelerator.id, modelServer: selectedModelServer.id });
                }
                setGuidePlanningPhase('ready');
            })
            .catch((error) => {
                if (!active) return;
                setGuidePlanningError(error instanceof Error ? error.message : 'Could not load guide catalog');
                setGuidePlanningPhase('idle');
            });
        return () => { active = false; };
    // The catalog is loaded once; selection changes are handled by the UI.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const handlePlanGuideDeployment = useCallback(async (environment = { mode: 'current' }) => {
        setGuidePlanningPhase('planning');
        setGuidePlanningError('');
        setStep('search-candidates', 'running');
        try {
            const result = await planGuideDeployment({ ...guideSelection, model: workload.model, environment });
            const summary = result.summary || {};
            const plannedCandidate = {
                id: `guide-${guideSelection.guide}-${guideSelection.accelerator}-${guideSelection.modelServer}`,
                name: `${guideSelection.guide}-${guideSelection.accelerator}-${guideSelection.modelServer}.yaml`,
                source: 'official-guide',
                sourceLabel: 'Official llm-d Guide',
                family: 'Official Guide',
                topologyMode: guideSelection.guide,
                prefillTp: 0,
                prefillReplicas: 0,
                decodeTp: Number(summary.tensorParallelSize || 1),
                decodeReplicas: Number(summary.plannedReplicas || 1),
                totalGpus: Number(summary.acceleratorsPerReplica || summary.tensorParallelSize || 1) * Number(summary.plannedReplicas || 1),
                predicted: null,
                deployable: result.validation?.status !== 'invalid',
                validation: result.validation,
                candidateConfig: { guide: result.source, model: result.modelConfig, planningPatch: result.planningPatch },
                deployableConfiguration: result.plannedDeployment,
                configurationFile: null,
            };
            setPlanningResult(result);
            setCandidates([plannedCandidate]);
            setSelectedCandidateIds(plannedCandidate.deployable ? [plannedCandidate.id] : []);
            setGuidePlanningPhase('done');
            setStep('search-candidates', 'done');
            return result;
        } catch (error) {
            setGuidePlanningError(error instanceof Error ? error.message : 'Guide planning failed');
            setGuidePlanningPhase('ready');
            setStep('search-candidates', 'idle');
            return null;
        }
    }, [guideSelection, workload.model, setStep]);

    const handleUpdatePlannedYaml = useCallback((content) => {
        setPlanningResult((previous) => previous ? {
            ...previous,
            plannedDeployment: { ...previous.plannedDeployment, content },
        } : previous);
        setCandidates((previous) => previous?.map((candidate) => candidate.source === 'official-guide' ? {
            ...candidate,
            deployableConfiguration: { ...candidate.deployableConfiguration, content },
        } : candidate));
    }, []);

    const handleCheckCandidateSupport = useCallback(async () => {
        setCheckingCandidateSupport(true);
        setCandidateSupportError('');
        setCandidateSupport(null);
        try {
            const result = await checkOptimalBenchSupport(workload, candidateSearchConfig);
            setCandidateSupport(result);
            return result;
        } catch (error) {
            setCandidateSupportError(error instanceof Error ? error.message : 'Support check failed');
            return null;
        } finally {
            setCheckingCandidateSupport(false);
        }
    }, [workload, candidateSearchConfig]);

    const handleLoadConfigurations = useCallback(async (requestedSourceIds = candidateSourceIds) => {
        const loadId = configurationLoadId.current + 1;
        configurationLoadId.current = loadId;
        if (!requestedSourceIds.length) {
            setSourceConfigurations([]);
            setCandidates(null);
            setSelectedCandidateIds([]);
            setCandidateSearchError('');
            setConfigurationPhase('idle');
            setStep('search-candidates', 'idle');
            return;
        }
        setStep('search-candidates', 'running');
        setConfigurationPhase('loading');
        setCandidateSearchError('');
        try {
            const generatedSourceIds = requestedSourceIds.filter((source) => source !== 'historical' && source !== 'manual');
            const loadSourceIds = [...generatedSourceIds];
            const sourceLoads = generatedSourceIds.map(async (source) => ({
                source,
                candidates: await searchOptimalBenchCandidates(workload, [source], candidateSearchConfig, manualCandidate),
            }));
            if (requestedSourceIds.includes('historical')) {
                loadSourceIds.push('historical');
                sourceLoads.push(searchCandidates(workload, ['historical'], manualCandidate)
                    .then((sourceCandidates) => ({ source: 'historical', candidates: sourceCandidates })));
            }
            const settledLoads = await Promise.allSettled(sourceLoads);
            if (loadId !== configurationLoadId.current) return;
            const loadedCandidates = settledLoads
                .filter((result) => result.status === 'fulfilled')
                .flatMap((result) => result.value.candidates);
            const loadErrors = settledLoads
                .map((result, index) => result.status === 'rejected'
                    ? `${CANDIDATE_SOURCES.find((item) => item.id === loadSourceIds[index])?.label || loadSourceIds[index] || 'Source'}: ${result.reason instanceof Error ? result.reason.message : 'load failed'}`
                    : null)
                .filter(Boolean);
            const firstConfigurationBySource = new Set();
            const files = loadedCandidates.map((candidate) => {
                const file = toConfigurationFile(candidate, workload, candidateSearchConfig);
                file.selected = !firstConfigurationBySource.has(candidate.source);
                firstConfigurationBySource.add(candidate.source);
                return file;
            });
            if (requestedSourceIds.includes('manual')) {
                const manualPayload = manualCandidate.inputMode === 'yaml' ? manualCandidate.yamlText : JSON.stringify({
                    type: manualCandidate.servingMode === 'agg' ? 'baseline' : 'pd',
                    model: workload.model,
                    hardware: {
                        accelerator_type: /b60|xpu|pvc|max_/i.test(candidateSearchConfig.aicSystemName) ? 'xpu' : 'cuda',
                        accelerator_model: candidateSearchConfig.aicSystemName,
                        accelerator_count: Number(candidateSearchConfig.totalGpus),
                        aic_system_name: candidateSearchConfig.aicSystemName,
                        aic_backend_name: candidateSearchConfig.aicBackendName,
                    },
                    serving: manualCandidate.servingMode === 'agg' ? { tp: Number(manualCandidate.tp), replicas: Number(manualCandidate.replicas) } : undefined,
                    prefill: manualCandidate.servingMode !== 'agg' ? { tp: Number(manualCandidate.prefillTp), replicas: Number(manualCandidate.prefillReplicas), batch_size: Number(manualCandidate.prefillBatchSize) } : undefined,
                    decode: manualCandidate.servingMode !== 'agg' ? { tp: Number(manualCandidate.decodeTp), replicas: Number(manualCandidate.decodeReplicas), batch_size: Number(manualCandidate.decodeBatchSize) } : undefined,
                    max_model_len: Number(workload.isl) + Number(workload.osl),
                }, null, 2);
                if (!manualPayload?.trim()) throw new Error('Upload or enter a manual configuration first');
                files.push({
                    id: `manual-${Date.now()}`,
                    source: 'manual',
                    name: manualCandidate.yamlFilename || `${manualCandidate.name || 'manual-configuration'}.yaml`,
                    inputMode: manualCandidate.inputMode,
                    payloadText: manualPayload,
                    selected: true,
                });
            }
            setSourceConfigurations(files);
            setCandidates(null);
            setSelectedCandidateIds([]);
            setCandidateSearchError(loadErrors.length ? `No configuration files are available from: ${loadErrors.join('; ')}` : '');
            setConfigurationPhase('ready');
            setStep('search-candidates', 'idle');
        } catch (error) {
            if (loadId !== configurationLoadId.current) return;
            setCandidateSearchError(error instanceof Error ? error.message : 'Candidate search failed');
            setConfigurationPhase('idle');
            setStep('search-candidates', 'idle');
        }
    }, [workload, candidateSourceIds, candidateSearchConfig, manualCandidate, setStep]);

    const handleToggleCandidateSource = useCallback((source) => {
        const nextSources = candidateSourceIds.includes(source)
            ? candidateSourceIds.filter((item) => item !== source)
            : [...candidateSourceIds, source];
        setCandidateSourceIds(nextSources);
        handleLoadConfigurations(nextSources);
    }, [candidateSourceIds, handleLoadConfigurations]);

    useEffect(() => {
        if (initialConfigurationLoadStarted.current) return;
        initialConfigurationLoadStarted.current = true;
        handleLoadConfigurations(candidateSourceIds);
    }, [candidateSourceIds, handleLoadConfigurations]);

    const updateSourceConfiguration = useCallback((id, updates) => {
        setSourceConfigurations((previous) => previous.map((item) => item.id === id ? { ...item, ...updates } : item));
    }, []);

    const handleGenerateConfigurations = useCallback(async () => {
        const selected = sourceConfigurations.filter((item) => item.selected);
        if (!selected.length) return;
        setStep('search-candidates', 'running');
        setConfigurationPhase('generating');
        setCandidateSearchError('');
        try {
            const groups = selected.reduce((accumulator, item) => {
                (accumulator[item.source] ||= []).push(item);
                return accumulator;
            }, {});
            const resolved = [];
            for (const [source, configurations] of Object.entries(groups)) {
                const response = await resolveConfigurations({
                    candidate_source: { name: SOURCE_API_NAMES[source], run_id: `prism-${Date.now()}` },
                    configurations: configurations.map((item) => ({
                        configuration_id: item.id,
                        result_id: item.id,
                        input_mode: item.inputMode,
                        payload: item.payloadText,
                    })),
                    target: {},
                });
                resolved.push(...response.results);
            }
            const invalid = resolved.filter((item) => item.validation.status === 'invalid');
            if (invalid.length) {
                const details = invalid.flatMap((item) => item.validation.errors.map((error) => `${item.configuration_id}: ${error}`));
                throw new Error(details.join('; '));
            }
            const generated = await Promise.all(resolved.map(async (result, index) => {
                const rendered = await renderConfiguration(result.candidate_config, {
                    format: 'helm',
                    guide_ref: `${result.candidate_config.type}-deployment`,
                    template_ref: `templates/${result.candidate_config.type}`,
                });
                const baseName = sourceConfigurations.find((item) => item.id === result.configuration_id)?.name
                    || `${result.candidate_config.type}-${index + 1}.yaml`;
                const saved = await saveConfiguration(rendered.deployable_configuration, baseName);
                return toDeploymentCandidate(result, rendered, saved, index);
            }));
            setCandidates(generated);
            setSelectedCandidateIds(generated.map((candidate) => candidate.id));
            setConfigurationPhase('done');
            setStep('search-candidates', 'done');
        } catch (error) {
            setCandidateSearchError(error instanceof Error ? error.message : 'Configuration generation failed');
            setConfigurationPhase('ready');
            setStep('search-candidates', 'idle');
        }
    }, [sourceConfigurations, setStep]);

    const handleDeploy = useCallback(async (remotePassword = '') => {
        setStep('deployment', 'running');
        setDeployProgress({ phase: 'Starting…', pct: 0 });
        const selected = candidates?.filter((candidate) => selectedCandidateIds.includes(candidate.id)) || [];
        const plans = selected.length ? selected : [null];
        const results = [];
        try {
            for (let index = 0; index < plans.length; index += 1) {
                const candidate = plans[index];
                const serviceName = plans.length > 1 ? `${deployConfig.name}-${candidate.source}` : deployConfig.name;
                const plan = {
                    ...deployConfig,
                    name: serviceName,
                    namespace: plans.length > 1 ? `${deployConfig.namespace}-${candidate.source}`.slice(0, 63) : deployConfig.namespace,
                    candidateId: candidate?.id,
                    candidateName: candidate?.name,
                    source: candidate?.source || 'manual',
                    model: workload.model,
                    prefillTp: candidate?.prefillTp || 0,
                    prefillReplicas: candidate?.prefillReplicas || 0,
                    decodeTp: candidate?.decodeTp || 1,
                    decodeReplicas: candidate?.decodeReplicas || Number(deployConfig.replicas) || 1,
                };
                let result;
                setDeployProgress({
                    phase: `${candidate?.name || serviceName} · Connecting and starting remote deployment`,
                    pct: Math.round((index / plans.length) * 100),
                    serviceIndex: index + 1,
                    serviceCount: plans.length,
                });
                result = await deployRemote(plan, remoteTarget, remotePassword);
                setDeployments((previous) => [result, ...previous.filter((item) => item.id !== result.id)]);
                setActiveDeploymentId(result.id);
                let consecutivePollErrors = 0;
                for (let attempt = 0; attempt < 120; attempt += 1) {
                    await wait(5000);
                    let live;
                    try {
                        live = await getRemoteDeploymentStatus(result.namespace, remoteTarget, remotePassword);
                        consecutivePollErrors = 0;
                    } catch (error) {
                        consecutivePollErrors += 1;
                        if (consecutivePollErrors >= 3) throw error;
                        setDeployProgress({
                            phase: `${candidate?.name || serviceName} · status check ${consecutivePollErrors}/3 failed, retrying`,
                            pct: Math.min(95, 10 + Math.round((attempt / 120) * 85)),
                            serviceIndex: index + 1,
                            serviceCount: plans.length,
                        });
                        continue;
                    }
                    result = { ...result, ...live, status: live.status, lastCheckedAt: new Date().toISOString() };
                    setDeployments((previous) => previous.map((item) => item.id === result.id ? result : item));
                    setDeployProgress({
                        phase: `${candidate?.name || serviceName} · ${live.podsReady}/${live.podsTotal} pods ready${live.status === 'ready_no_endpoint' ? ' · waiting for endpoint' : ''}`,
                        pct: Math.min(95, 10 + Math.round((attempt / 120) * 85)),
                        serviceIndex: index + 1,
                        serviceCount: plans.length,
                    });
                    if (live.status === 'ready') break;
                    if (live.status === 'failed' || (live.status === 'not_found' && attempt >= 6)) {
                        throw new Error(live.error || `Remote deployment ${live.status}`);
                    }
                    if (attempt === 119) throw new Error('Timed out waiting for pods and gateway endpoint after 10 minutes');
                }
                results.push(result);
            }
            setDeployments((previous) => [...results.filter((result) => !previous.some((item) => item.id === result.id)), ...previous]);
            setActiveDeploymentId(results[0].id);
            setDeployProgress({ phase: 'Deployment started', pct: 100 });
            setStep('deployment', 'done');
            return results;
        } catch (error) {
            setStep('deployment', 'idle');
            setDeployProgress(null);
            throw error;
        }
    }, [candidates, selectedCandidateIds, deployConfig, remoteTarget, workload.model, setStep]);

    const refreshRemoteDeployment = useCallback(async (deployment, password = '') => {
        const live = await getRemoteDeploymentStatus(deployment.namespace, remoteTarget, password);
        setDeployments((previous) => previous.map((item) => item.id === deployment.id
            ? { ...item, ...live, lastCheckedAt: new Date().toISOString() }
            : item));
        return live;
    }, [remoteTarget]);

    const loadRemoteDeploymentLogs = useCallback(async (deployment, password = '', pod = '') => (
        getRemoteDeploymentLogs(deployment.namespace, remoteTarget, password, pod, 200)
    ), [remoteTarget]);

    const teardownRemote = useCallback(async (deployment, password = '') => {
        const result = await teardownRemoteDeployment(deployment.namespace, remoteTarget, password);
        setDeployments((previous) => previous.map((item) => item.id === deployment.id
            ? { ...item, status: 'deleted', endpoint: null, pods: [], logTail: result.logTail }
            : item));
        return result;
    }, [remoteTarget]);

    const handleBenchmark = useCallback(async () => {
        const deployment = deployments.find((item) => item.id === activeDeploymentId);
        if (!deployment) return;
        setStep('benchmark', 'running');
        const deployedCandidate = candidates?.find((candidate) => candidate.id === deployment.candidateId);
        const selected = deployedCandidate ? [{
            ...deployedCandidate,
            predicted: deployedCandidate.predicted || { ttftMs: 180, tpotMs: 18, throughputTps: 2100 },
        }] : [{
            id: deployment.candidateId || deployment.id,
            name: deployment.candidateName,
            totalGpus: deployment.nodes * deployment.gpusPerNode,
            predicted: { ttftMs: 180, tpotMs: 18, throughputTps: 2100 },
        }];
        const results = await runBenchmark(deployment, selected);
        setBenchmarkRuns((previous) => [...results, ...previous]);
        setSelectedBenchmarkIds(results.map((result) => result.id));
        setStep('benchmark', 'done');
    }, [deployments, activeDeploymentId, candidates, setStep]);

    const handleSimulation = useCallback(async () => {
        const deployment = deployments.find((item) => item.id === activeDeploymentId);
        if (!deployment) return;
        setStep('simulation', 'running');
        const result = await runSimulation(deployment, workload);
        setSimulationRuns((previous) => [result, ...previous]);
        setStep('simulation', 'done');
    }, [deployments, activeDeploymentId, workload, setStep]);

    const handleAnalyze = useCallback(async () => {
        const selected = benchmarkRuns.filter((run) => selectedBenchmarkIds.includes(run.id));
        if (!selected.length) return;
        setStep('performance-tco', 'running');
        const rows = await computeTco(selected, workload.accelerator);
        const recommendation = await recommend(rows, sla);
        setTco(rows);
        setRec(recommendation);
        setStep('performance-tco', 'done');
    }, [benchmarkRuns, selectedBenchmarkIds, workload.accelerator, sla, setStep]);

    const value = {
        workload, setWorkload,
        status, st, setStep, sla, progressPct,
        candidateSourceIds, setCandidateSourceIds, handleToggleCandidateSource, candidateSearchConfig, setCandidateSearchConfig,
        guideCatalog, guideSelection, setGuideSelection, guidePlanningPhase, guidePlanningError, planningResult, handlePlanGuideDeployment, handleUpdatePlannedYaml,
        manualCandidate, setManualCandidate, candidateSearchError,
        candidateSupport, candidateSupportError, checkingCandidateSupport, handleCheckCandidateSupport,
        sourceConfigurations, updateSourceConfiguration, configurationPhase,
        candidates, selectedCandidateIds, setSelectedCandidateIds,
        deployConfig, setDeployConfig, remoteTarget, setRemoteTarget,
        deployments, activeDeploymentId, setActiveDeploymentId, deployProgress,
        benchmarkRuns, simulationRuns, selectedBenchmarkIds, setSelectedBenchmarkIds, tco, rec,
        handleLoadConfigurations, handleGenerateConfigurations, handleDeploy, handleBenchmark, handleSimulation, handleAnalyze,
        refreshRemoteDeployment, loadRemoteDeploymentLogs, teardownRemote,
    };

    return <WorkflowContext.Provider value={value}>{children}</WorkflowContext.Provider>;
}
