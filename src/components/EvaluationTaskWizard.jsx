import { useEffect, useState } from "react";
import {
    AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronLeft,
    ChevronRight, Code2, Ellipsis, ExternalLink, GitCompareArrows, Pencil, Play, Plus, RefreshCw, Settings2, SlidersHorizontal, Trash2,
} from "lucide-react";
import EvaluationConfigurationEditor from "./EvaluationConfigurationEditor";
import BenchmarkInputs from "./evaluation/BenchmarkInputs";
import { BUILT_IN_SUITES, suiteScenarioPayload } from "./evaluation/benchmarkSuites";
import { Badge, Button, Modal } from "./ui";
import { StorageVolumeSelect } from "./common/StorageVolumeSelect";
import { listStorageVolumes } from "./StorageManagement/storageManagementBackend";
import { listModelCacheEntries } from "./ModelCache/modelCacheBackend";
import { loadClusterOverview, loadClusters, selectCluster } from "./OptimizationWorkspace/clusterBackend";
import { deleteConfigurationArtifact, loadConfigurationArtifacts, loadConfigurationCapabilities, renderConfiguration, saveConfiguration } from "./OptimizationWorkspace/configurationBackend";
import { getDeploymentExecutions } from "./OptimizationWorkspace/remoteDeployBackend";
import { loadGuideCatalog, planGuideDeployment } from "./OptimizationWorkspace/guidePlanningBackend";
import { createBenchmarkRun, createEvaluation } from "../features/evaluation/client";
import {
    applyRecommendedWorkload, benchmarkWorkloadMode, comparisonArms, configurationSummary, defaultEvaluationGoal,
    evaluationEvidence, evaluationGoals, evaluationValidation, requiredBaselineTypes, scenariosForGoal,
} from "../features/evaluation/capabilities";
import { matchesEvaluationSetup, retainCompatibleConfigurations } from "../features/evaluation/setup";
import { comparisonName } from "../features/evaluation/domain";
import { readEvaluationIntent, storeEvaluationIntent } from "../features/evaluation/transfer";
import { MODELS } from "../data/modelCatalog";

const STEPS = ["Evaluation Setup", "Configurations", "Benchmark", "Review"];
const DEFAULT_LOAD_LEVELS = [1, 2, 4, 8, 16];
const inputClass = "mt-1 h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs text-slate-100 outline-none focus:border-cyan-400";

function artifactCluster(artifact) {
    return artifact?.deployable_configuration?.provenance?.cluster_ref || {};
}

function artifactContent(artifact) {
    return artifact?.deployable_configuration?.content || {};
}

function benchmarkFor(provider) {
    return applyRecommendedWorkload({
        harness: "inference-perf",
        workload: "sanity_random.yaml",
        parallelism: 1,
        wait_timeout_seconds: 7200,
        warmup_requests: 2,
        matrix: [],
        concurrency_stages: [],
        shared_prefix: null,
    }, provider);
}

function benchmarkLabel(benchmark) {
    if (benchmark?.shared_prefix) {
        const stages = benchmark.shared_prefix.stages || [];
        const rates = stages.map((item) => item.rate).filter((value) => value != null);
        return `${benchmark.shared_prefix.num_groups} prefix groups · ${rates.length ? `${rates[0]} → ${rates.at(-1)} req/s` : "staged load"}`;
    }
    if (benchmark?.matrix?.length) {
        return `${benchmark.matrix.length} ISL/OSL geometries · ${(benchmark.concurrency_stages || []).length} load stages`;
    }
    return benchmark?.workload || "Guide-recommended traffic";
}

function expandTestLoadSweep(tests) {
    return tests.flatMap((test) => {
        if (benchmarkWorkloadMode(test.benchmark) !== "profile") return [test];
        return DEFAULT_LOAD_LEVELS.map((parallelism) => ({
            ...test,
            id: `${test.id}-load-${parallelism}`,
            name: `${test.name} · load ${parallelism}`,
            benchmark: { ...test.benchmark, parallelism },
        }));
    });
}

function defaultTaskName(guide) {
    const label = guide?.label || "Evaluation";
    return `${label} · ${new Date().toLocaleDateString(undefined, { month: "short", day: "2-digit" })}`;
}

function timestampSuffix() {
    return new Date().toISOString().replace(/\D/g, "").slice(0, 14);
}

function defaultDeploymentName() {
    return `evaluation-serving-${timestampSuffix()}`;
}

function deploymentServiceName(base, artifact, index, suffix) {
    const guide = artifact?.deployable_configuration?.provider_ref || `config-${index + 1}`;
    const timestampedBase = /-\d{14}$/.test(base) ? base : `${base}-${suffix}`;
    return `${timestampedBase}-${guide}-${index + 1}`
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 63);
}

function SectionLabel({ children }) {
    return <p className="text-[9px] font-bold uppercase tracking-[0.18em] text-slate-500">{children}</p>;
}

function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === "object") return Object.keys(value).sort().reduce((result, key) => {
        result[key] = canonicalize(value[key]);
        return result;
    }, {});
    return value;
}

async function sha256(value) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function configurationFacts(artifact, provider) {
    const summary = configurationSummary(artifact, provider);
    const content = artifact?.deployable_configuration?.content || {};
    const decode = content.decode || content.serving || {};
    const prefill = content.prefill || null;
    const replicas = Number(decode.replicaCount ?? decode.replicas ?? 0);
    const tp = Number(decode.tensorParallelSize ?? decode.tensor_parallel_size ?? 0);
    const prefillReplicas = Number(prefill?.replicaCount ?? prefill?.replicas ?? 0);
    const prefillTp = Number(prefill?.tensorParallelSize ?? prefill?.tensor_parallel_size ?? 0);
    return {
        ...summary,
        replicas,
        tp,
        prefillReplicas,
        prefillTp,
        gpu: replicas * tp + prefillReplicas * prefillTp,
        runtime: content.runtime?.modelServer || content.runtime?.backend || "vLLM",
        blockSize: content.customParameters?.find?.((item) => item.name === "block-size")?.value
            || content.custom_parameters?.find?.((item) => item.name === "block-size")?.value,
    };
}

export default function EvaluationTaskWizard({ onNavigate }) {
    const returningIntent = readEvaluationIntent();
    const [step, setStep] = useState(0);
    const [name, setName] = useState(returningIntent?.name || "");
    const [template, setTemplate] = useState(returningIntent?.workloads?.[0]?.guide || "");
    const [catalog, setCatalog] = useState([]);
    const [editorResources, setEditorResources] = useState(null);
    const [editorBusy, setEditorBusy] = useState(false);
    const [configurationNotice, setConfigurationNotice] = useState("");
    const [providers, setProviders] = useState(new Map());
    const [artifacts, setArtifacts] = useState([]);
    const [artifactIds, setArtifactIds] = useState([]);
    const [configurationSources, setConfigurationSources] = useState({});
    const [openMenuId, setOpenMenuId] = useState("");
    const [cloningArtifactId, setCloningArtifactId] = useState("");
    const [yamlArtifact, setYamlArtifact] = useState(null);
    const [yamlText, setYamlText] = useState("");
    const [yamlLoading, setYamlLoading] = useState(false);
    const [yamlSaving, setYamlSaving] = useState(false);
    const [comparisonGuides, setComparisonGuides] = useState([]);
    const [comparisonParameters, setComparisonParameters] = useState({});
    const [editingComparisonGuide, setEditingComparisonGuide] = useState("");
    const [selectedBaselines, setSelectedBaselines] = useState([]);
    const [includeRawVllm, setIncludeRawVllm] = useState(false);
    const [goal, setGoal] = useState("");
    const [sharedModel, setSharedModel] = useState(returningIntent?.workloads?.[0]?.model || "Qwen/Qwen3-0.6B");
    const [storageVolumeId, setStorageVolumeId] = useState(returningIntent?.runtime?.storage_volume_id || "");
    const modelSource = storageVolumeId ? "auto-cache" : "huggingface";
    const modelPath = "";
    const [storageVolumes, setStorageVolumes] = useState([]);
    const [sharedRuntime] = useState("vllm");
    const [deploymentName, setDeploymentName] = useState(returningIntent?.deployment_name || defaultDeploymentName);
    const [imageMode] = useState("use-upstream-image");
    const [runtimeImage] = useState("ghcr.io/llm-d/llm-d-xpu:v0.9.0");
    const [buildSourceUrl] = useState("");
    const [clusters, setClusters] = useState([]);
    const [selectedClusterId, setSelectedClusterId] = useState(() => sessionStorage.getItem("prism_cluster_server_id") || "");
    const [connectedCluster, setConnectedCluster] = useState(null);
    const [clusterHardware, setClusterHardware] = useState(null);
    const [clusterLoading, setClusterLoading] = useState(true);
    const [storageLoading, setStorageLoading] = useState(false);
    const [storageError, setStorageError] = useState("");
    const [storageReloadToken, setStorageReloadToken] = useState(0);
    const [cachedModelIds, setCachedModelIds] = useState([]);
    const [customizeBenchmark, setCustomizeBenchmark] = useState(false);
    const [customBenchmark, setCustomBenchmark] = useState(null);
    const [workloadMode, setWorkloadMode] = useState("profile");
    const [suiteProfileId, setSuiteProfileId] = useState("custom");
    const [suiteScenarioIds, setSuiteScenarioIds] = useState([]);
    const [suiteDefaults, setSuiteDefaults] = useState({ isl: 256, osl: 128, concurrency: 1, requests: 32 });
    const [selectedTestIds, setSelectedTestIds] = useState([]);
    const [preserveDeployment, setPreserveDeployment] = useState(false);
    const [minimumSuccessRate, setMinimumSuccessRate] = useState(99);
    const [configurationEditor, setConfigurationEditor] = useState(null);
    const [targetMode, setTargetMode] = useState("configurations");
    const [endpointSource, setEndpointSource] = useState("discovered");
    const [readyDeployments, setReadyDeployments] = useState([]);
    const [targetId, setTargetId] = useState("");
    const [customEndpoint, setCustomEndpoint] = useState("");
    const [loading, setLoading] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    useEffect(() => {
        if (!openMenuId) return undefined;
        const closeMenu = () => setOpenMenuId("");
        const closeOnEscape = (event) => {
            if (event.key === "Escape") closeMenu();
        };
        window.addEventListener("click", closeMenu);
        window.addEventListener("keydown", closeOnEscape);
        return () => {
            window.removeEventListener("click", closeMenu);
            window.removeEventListener("keydown", closeOnEscape);
        };
    }, [openMenuId]);

    useEffect(() => {
        Promise.all([loadGuideCatalog(), loadConfigurationCapabilities(), loadConfigurationArtifacts(), getDeploymentExecutions({ status: "ready" }).catch(() => [])])
            .then(([guideCatalog, capabilities, savedArtifacts, deployments]) => {
                const nextProviders = new Map((capabilities.providers || []).map((provider) => [provider.id, provider]));
                const guides = (guideCatalog.guides || []).filter((guide) => nextProviders.has(guide.id));
                setEditorResources({ catalog: guideCatalog, capabilities });
                setProviders(nextProviders);
                setCatalog(guides);
                setArtifacts(savedArtifacts || []);
                setReadyDeployments(deployments || []);
                setTargetId(deployments?.[0]?.execution_id || "");
                setTemplate((current) => guides.some((guide) => guide.id === current) ? current : guides[0]?.id || "");
                setError("");
            })
            .catch((nextError) => setError(nextError.message || "Unable to load evaluation inputs"))
            .finally(() => setLoading(false));
    }, []);

    useEffect(() => {
        let active = true;
        setClusterLoading(true);
        loadClusters()
            .then((payload) => {
                if (!active) return;
                const items = Array.isArray(payload?.items) ? payload.items : [];
                setClusters(items);
                setSelectedClusterId((current) => items.some((item) => item.id === current && item.ready) ? current : items.find((item) => item.ready)?.id || "");
            })
            .catch((nextError) => active && setError(nextError.message || "Unable to load clusters"))
            .finally(() => active && setClusterLoading(false));
        return () => { active = false; };
    }, []);

    useEffect(() => {
        if (!selectedClusterId) {
            setConnectedCluster(null);
            setClusterHardware(null);
            sessionStorage.removeItem("prism_cluster_session_id");
            sessionStorage.removeItem("prism_cluster_server_id");
            sessionStorage.removeItem("prism_cluster_connection");
            return undefined;
        }
        let active = true;
        setClusterLoading(true);
        Promise.all([selectCluster(selectedClusterId), loadClusterOverview(selectedClusterId)])
            .then(([payload, overview]) => {
                if (!active) return;
                const nextCluster = { session_id: payload.sessionId, id: payload.cluster.id, name: payload.cluster.name || payload.cluster.id, transport: "managed-kubeconfig" };
                setConnectedCluster(nextCluster);
                setClusterHardware(overview?.kubernetes?.hardware || null);
                sessionStorage.setItem("prism_cluster_session_id", nextCluster.session_id);
                sessionStorage.setItem("prism_cluster_server_id", nextCluster.id);
                sessionStorage.setItem("prism_cluster_connection", JSON.stringify({ sessionId: nextCluster.session_id, serverId: nextCluster.id, name: nextCluster.name, transport: nextCluster.transport }));
            })
            .catch((nextError) => active && setError(nextError.message || "Unable to activate cluster"))
            .finally(() => active && setClusterLoading(false));
        return () => { active = false; };
    }, [selectedClusterId]);

    useEffect(() => {
        if (!selectedClusterId || !storageVolumeId) {
            setCachedModelIds([]);
            return undefined;
        }
        const controller = new AbortController();
        listModelCacheEntries({ clusterId: selectedClusterId, storageVolumeId, signal: controller.signal })
            .then((entries) => {
                if (controller.signal.aborted) return;
                setCachedModelIds(entries
                    .filter((entry) => entry.status === "ready" && entry.source?.kind === "huggingface")
                    .map((entry) => String(entry.source?.huggingface?.repoId || "").trim())
                    .filter(Boolean));
            })
            .catch((nextError) => {
                if (nextError?.name === "AbortError") return;
                setCachedModelIds([]);
            });
        return () => controller.abort();
    }, [selectedClusterId, storageVolumeId]);

    useEffect(() => {
        if (!selectedClusterId) {
            setStorageVolumes([]);
            return undefined;
        }
        const controller = new AbortController();
        setStorageLoading(true);
        setStorageError("");
        listStorageVolumes({ clusterId: selectedClusterId, purpose: "model-cache", signal: controller.signal })
            .then((items) => {
                const readyItems = items.filter((item) => item.status === "ready");
                setStorageVolumes(readyItems);
                setStorageVolumeId((current) => readyItems.some((item) => item.id === current) ? current : readyItems.length === 1 ? readyItems[0].id : "");
            })
            .catch((nextError) => {
                if (nextError?.name === "AbortError") return;
                setStorageVolumes([]);
                setStorageError(nextError.message || "Unable to load model-cache storage");
            })
            .finally(() => setStorageLoading(false));
        return () => controller.abort();
    }, [selectedClusterId, storageReloadToken]);

    const provider = providers.get(template);
    const selectedArtifacts = artifactIds.map((id) => artifacts.find((item) => item.artifact_id === id)).filter(Boolean);
    const cluster = connectedCluster || {};
    const cacheValidation = storageLoading ? { state: 'loading' }
        : storageError ? { state: 'error', message: storageError }
        : storageVolumeId ? { state: 'ready' }
        : { state: 'no-volume' };
    const sharedContext = { cluster: clusterLoading ? {} : cluster, clusterHardware, model: sharedModel, modelSource, modelPath: modelSource === 'auto-cache' ? storageVolumes.find((item) => item.id === storageVolumeId)?.localDisk?.hostPath || '' : modelPath, storageVolumeId, modelServer: sharedRuntime, deploymentName, imageMode, image: runtimeImage, buildSourceUrl, storageVolume: storageVolumes.find((item) => item.id === storageVolumeId), cacheValidation };
    const compatibleSavedArtifacts = artifacts.filter((item) => matchesEvaluationSetup(item, sharedContext));
    const modelOptions = [...new Set([...MODELS.map((item) => item.repository), ...cachedModelIds])].filter(Boolean).sort();
    const recommendedBenchmark = benchmarkFor(provider);
    const effectiveBenchmark = customBenchmark || recommendedBenchmark;
    const baselines = requiredBaselineTypes(provider);
    const goals = evaluationGoals(provider);
    const selectedGoal = goals.find((item) => item.id === goal) || goals[0];
    const scenarios = scenariosForGoal(provider, selectedGoal?.id);
    const recommendedTests = scenarios.length ? scenarios : [{ id: "recommended", name: "Recommended benchmark", description: "Guide-recommended performance test.", benchmark: recommendedBenchmark }];
    const recommendedTestKey = `${template}:${selectedGoal?.id || ''}:${recommendedTests.map((item) => item.id).join('|')}`;
    const selectedRecommendedTests = recommendedTests.filter((item) => selectedTestIds.includes(item.id));
    const suiteProfile = BUILT_IN_SUITES.find((item) => item.id === suiteProfileId);
    const tests = suiteProfile
        ? suiteProfile.scenarios
            .filter((item) => suiteScenarioIds.includes(item.id))
            .map((item) => suiteScenarioPayload(item, suiteDefaults, effectiveBenchmark))
        : customizeBenchmark && customBenchmark
            ? [{ id: "custom", name: "Custom workload", description: "Custom benchmark workload.", benchmark: customBenchmark }]
            : selectedRecommendedTests;
    const executionTests = expandTestLoadSweep(tests);
    const evidence = evaluationEvidence(provider);
    const validation = evaluationValidation(provider);
    const arms = comparisonArms(provider);
    const effectiveBaselines = [...new Set([...selectedBaselines, ...(includeRawVllm ? ["direct-vllm"] : [])])];
    const runCount = targetMode === "existing" ? executionTests.length : (selectedArtifacts.length + effectiveBaselines.length + comparisonGuides.length) * executionTests.length;
    const artifactSummaries = selectedArtifacts.map((item) => configurationSummary(item, providers.get(item.deployable_configuration?.provider_ref)));
    const parity = artifactSummaries.length < 2 ? { model: true, cluster: true, runtime: true } : {
        model: new Set(artifactSummaries.map((item) => item.model)).size === 1,
        cluster: new Set(selectedArtifacts.map((item) => artifactCluster(item).session_id)).size === 1,
        runtime: new Set(selectedArtifacts.map((item) => item.deployable_configuration?.content?.runtime?.image || "default")).size === 1,
    };
    const candidateRunMatrix = selectedArtifacts.flatMap((selectedArtifact, artifactIndex) => {
        const itemSummary = artifactSummaries[artifactIndex];
        return executionTests.map((test) => ({ configuration: `${String.fromCharCode(65 + artifactIndex)} · ${itemSummary?.guide}`, test: test.name, type: "Common" }));
    });
    const referenceRunMatrix = effectiveBaselines.flatMap((baseline) => executionTests.map((test) => ({ configuration: comparisonName(baseline), test: test.name, type: "Reference" })));
    const comparisonRunMatrix = comparisonGuides.flatMap((guideId) => executionTests.map((test) => ({ configuration: providers.get(guideId)?.label || guideId, test: test.name, type: "Comparison" })));
    const existingRunMatrix = targetMode === "existing" ? executionTests.map((test) => ({ configuration: "Existing deployment", test: test.name, type: "Candidate" })) : [];
    const runMatrix = [...existingRunMatrix, ...candidateRunMatrix, ...comparisonRunMatrix, ...referenceRunMatrix];
    const loadLevels = [...new Set(executionTests.flatMap((test) => test.benchmark?.shared_prefix?.stages?.map((stage) => stage.rate)
        || test.benchmark?.concurrency_stages?.map((stage) => stage.concurrency)
        || [test.benchmark?.parallelism]).filter((value) => value != null))].sort((a, b) => a - b);

    useEffect(() => {
        setGoal(defaultEvaluationGoal(providers.get(template)));
        setSelectedBaselines([]);
        setCustomizeBenchmark(false);
        setCustomBenchmark(null);
        setWorkloadMode("profile");
        const nextGuide = catalog.find((item) => item.id === template);
        setName((current) => !current || current === "Evaluation" || catalog.some((item) => current.startsWith(`${item.label} ·`)) ? defaultTaskName(nextGuide) : current);
    }, [template, providers, catalog]);

    useEffect(() => {
        setSelectedTestIds(recommendedTests.map((item) => item.id));
    }, [recommendedTestKey]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (step !== 2 || customBenchmark) return;
        const next = structuredClone(recommendedBenchmark || benchmarkFor(provider));
        if (next.shared_prefix) {
            next.shared_prefix.stages = [next.shared_prefix.stages?.[0] || { rate: 1, duration: 60 }];
        }
        setCustomBenchmark(next);
        setCustomizeBenchmark(true);
        setWorkloadMode(benchmarkWorkloadMode(next));
    }, [step, customBenchmark, recommendedBenchmark, provider]);

    const selectedClusters = new Set(selectedArtifacts.map((item) => artifactCluster(item).session_id).filter(Boolean));
    const setupIssues = [
        (!cluster.session_id || clusterLoading || cluster.id !== selectedClusterId) && "Cluster",
        !name.trim() && "Task name",
        !sharedModel.trim() && "Model ID",
        !deploymentName.trim() && "Deployment Name",
    ].filter(Boolean);
    const canContinue = step === 0
        ? targetMode === "existing"
            ? Boolean(name.trim() && (endpointSource === "discovered" ? targetId : customEndpoint.trim()))
            : Boolean(name.trim() && deploymentName.trim() && sharedModel.trim() && cluster.session_id && !clusterLoading && cluster.id === selectedClusterId)
        : step === 1
            ? targetMode === "existing"
                ? Boolean(endpointSource === "discovered" ? targetId : customEndpoint.trim())
                : Boolean(selectedArtifacts.length && selectedClusters.size === 1 && selectedArtifacts.every((item) => matchesEvaluationSetup(item, sharedContext)))
            : step === 2 ? tests.length > 0 : true;

    const openConfiguration = (guideId = template, mode = "defaults") => {
        storeEvaluationIntent({ operation: "create-evaluation", return_target: "optimization-evaluate-new", name, deployment_name: deploymentName, workloads: [{ guide: guideId, model: sharedModel, mount_path: modelPath }], runtime: { model_server: sharedRuntime, model_source: modelSource, mount_path: modelPath, storage_volume_id: storageVolumeId, image_mode: imageMode, image: runtimeImage, build_image_name: runtimeImage, build_source_url: buildSourceUrl }, clone_from_artifact_id: mode === "clone" ? artifactIds.at(-1) : null });
        setConfigurationEditor({ guideId, mode, artifact: mode === "clone" ? selectedArtifacts.at(-1) : null, key: `${guideId}-${Date.now()}` });
    };

    const acceptPublishedConfiguration = ({ artifacts: publishedArtifacts, advance = false }) => {
        const nextArtifacts = publishedArtifacts || [];
        setArtifacts((current) => [...nextArtifacts, ...current.filter((item) => !nextArtifacts.some((next) => next.artifact_id === item.artifact_id))]);
        setArtifactIds((current) => {
            if (configurationEditor?.mode === 'edit' && current.includes(configurationEditor.artifact?.artifact_id)) {
                const editedId = configurationEditor.artifact?.artifact_id;
                return current.flatMap((id) => id === editedId ? nextArtifacts.map((item) => item.artifact_id) : [id]);
            }
            return [...new Set([...current, ...nextArtifacts.map((item) => item.artifact_id)])];
        });
        setConfigurationSources((current) => ({
            ...current,
            ...Object.fromEntries(nextArtifacts.map((item) => [item.artifact_id, configurationEditor?.mode === 'clone' ? 'Cloned' : configurationEditor?.mode === 'edit' ? 'Customized' : 'Custom'])),
        }));
        if (nextArtifacts.length && (!selectedArtifacts.length || configurationEditor?.artifact?.artifact_id === selectedArtifacts[0]?.artifact_id)) {
            setTemplate(nextArtifacts[0].deployable_configuration?.provider_ref || template);
        }
        setConfigurationNotice(`${nextArtifacts.length} deployable YAML configuration${nextArtifacts.length === 1 ? '' : 's'} saved and selected.`);
        setEditorBusy(false);
        if (advance === 'another') {
            setConfigurationEditor({ guideId: configurationEditor?.guideId || template, mode: 'defaults', artifact: null, key: `next-${Date.now()}` });
        } else {
            setConfigurationEditor(null);
            setStep(1);
        }
    };

    const leaveSetupFor = (view) => {
        storeEvaluationIntent({ operation: "create-evaluation", return_target: "optimization-evaluate-new", name, deployment_name: deploymentName, workloads: [{ guide: template, model: sharedModel, mount_path: modelPath }], runtime: { model_server: sharedRuntime, model_source: modelSource, mount_path: modelPath, storage_volume_id: storageVolumeId, image_mode: imageMode, image: runtimeImage, build_image_name: runtimeImage, build_source_url: buildSourceUrl }, cluster_id: selectedClusterId });
        onNavigate(view);
    };

    const continueWizard = () => {
        if (step === 0) {
            if (targetMode === "existing") {
                setStep(2);
                return;
            }
            // Returning from Setup preserves compatible selections and the open draft.
            const retainedIds = retainCompatibleConfigurations(artifacts, artifactIds, sharedContext);
            setArtifactIds(retainedIds);
            setStep(1);
            if (!configurationEditor && !retainedIds.length && !artifacts.some((item) => matchesEvaluationSetup(item, sharedContext))) openConfiguration(template);
            return;
        }
        setStep((current) => current + 1);
    };

    const selectSavedConfiguration = (artifactId) => {
        const selectedArtifact = artifacts.find((item) => item.artifact_id === artifactId);
        if (selectedArtifact && !artifactIds.length) setTemplate(selectedArtifact.deployable_configuration?.provider_ref || "");
        setArtifactIds((current) => current.includes(artifactId)
            ? current.filter((id) => id !== artifactId)
            : [...current, artifactId]);
        setConfigurationSources((current) => ({ ...current, [artifactId]: "Saved" }));
    };

    const viewYaml = async (artifact) => {
        setYamlArtifact(artifact);
        setYamlText("");
        setYamlLoading(true);
        try {
            const response = await fetch(`/api/v1/configurations/artifacts/${encodeURIComponent(artifact.artifact_id)}/manifest`);
            if (!response.ok) throw new Error(`Unable to load YAML (${response.status})`);
            setYamlText(await response.text());
        } catch (nextError) {
            setError(nextError.message || "Unable to load configuration YAML");
            setYamlArtifact(null);
        } finally {
            setYamlLoading(false);
        }
    };

    const saveEditedYaml = async () => {
        if (!yamlArtifact || !yamlText.trim()) return;
        setYamlSaving(true);
        try {
            const source = yamlArtifact.deployable_configuration;
            const manifestChecksum = await sha256(yamlText);
            const content = {
                ...source.content,
                officialGuide: {
                    ...(source.content?.officialGuide || {}),
                    renderedManifest: yamlText,
                    manifestChecksum,
                },
            };
            const nextConfiguration = {
                ...source,
                content,
                checksum: await sha256(JSON.stringify(canonicalize(content))),
                provenance: {
                    ...(source.provenance || {}),
                    edited_from_artifact_id: yamlArtifact.artifact_id,
                    edited_at: new Date().toISOString(),
                },
            };
            const saved = await saveConfiguration(nextConfiguration, `evaluation-edited-${Date.now()}.yaml`);
            const nextArtifact = saved.artifact;
            setArtifacts((current) => [nextArtifact, ...current]);
            setArtifactIds((current) => current.map((id) => id === yamlArtifact.artifact_id ? nextArtifact.artifact_id : id));
            setConfigurationSources((current) => ({ ...current, [nextArtifact.artifact_id]: "YAML edited" }));
            setConfigurationNotice("Edited YAML saved as a new configuration and kept selected.");
            setYamlArtifact(null);
        } catch (nextError) {
            setError(nextError.message || "Unable to save edited YAML");
        } finally {
            setYamlSaving(false);
        }
    };

    const removeArtifact = async (artifact) => {
        if (!window.confirm("Delete this deployed configuration YAML? Historical Evaluation evidence is retained.")) return;
        try {
            await deleteConfigurationArtifact(artifact.artifact_id);
            setArtifacts((current) => current.filter((item) => item.artifact_id !== artifact.artifact_id));
            setArtifactIds((current) => current.filter((id) => id !== artifact.artifact_id));
            if (yamlArtifact?.artifact_id === artifact.artifact_id) setYamlArtifact(null);
        } catch (nextError) {
            setError(nextError.message || "Unable to delete configuration");
        }
    };

    const cloneArtifact = async (artifact) => {
        if (!artifact?.deployable_configuration || cloningArtifactId) return;
        setCloningArtifactId(artifact.artifact_id);
        setOpenMenuId("");
        try {
            const source = artifact.deployable_configuration;
            const clonedConfiguration = {
                ...source,
                provenance: {
                    ...(source.provenance || {}),
                    cloned_from_artifact_id: artifact.artifact_id,
                    cloned_at: new Date().toISOString(),
                },
            };
            const providerName = source.provider_ref || source.type || "configuration";
            const saved = await saveConfiguration(clonedConfiguration, `${providerName}-clone-${Date.now()}.yaml`);
            const clone = saved.artifact;
            setArtifacts((current) => [clone, ...current]);
            setArtifactIds((current) => [...current, clone.artifact_id]);
            setConfigurationSources((current) => ({ ...current, [clone.artifact_id]: "Cloned" }));
            setConfigurationNotice("Identical configuration cloned and selected. Use Edit only when changes are needed.");
        } catch (nextError) {
            setError(nextError.message || "Unable to clone configuration");
        } finally {
            setCloningArtifactId("");
        }
    };

    const comparisonGuideOptions = catalog.filter((item) => item.id !== selectedArtifacts[0]?.deployable_configuration?.provider_ref);
    const toggleComparisonGuide = (guideId) => setComparisonGuides((current) => current.includes(guideId)
        ? current.filter((item) => item !== guideId)
        : [...current, guideId]);
    const updateComparisonParameter = (guideId, key, value) => setComparisonParameters((current) => ({
        ...current,
        [guideId]: { ...(current[guideId] || {}), [key]: value },
    }));

    const editConfiguration = (artifact) => {
        storeEvaluationIntent({ operation: "create-evaluation", return_target: "optimization-evaluate-new", name, deployment_name: deploymentName, workloads: [{ guide: artifact.deployable_configuration?.provider_ref || template, model: sharedModel, mount_path: modelPath }], runtime: { model_server: sharedRuntime, model_source: modelSource, mount_path: modelPath, storage_volume_id: storageVolumeId, image_mode: imageMode, image: runtimeImage, build_image_name: runtimeImage, build_source_url: buildSourceUrl } });
        setConfigurationEditor({ guideId: artifact.deployable_configuration?.provider_ref || template, mode: "edit", artifact, key: `${artifact.artifact_id}-${Date.now()}` });
        setOpenMenuId("");
    };

    const enableBenchmarkCustomization = () => {
        setCustomizeBenchmark(true);
        if (customBenchmark) return;
        const next = structuredClone(recommendedBenchmark || benchmarkFor(provider));
        setCustomBenchmark(next);
        setWorkloadMode(benchmarkWorkloadMode(next));
    };

    const selectWorkloadMode = (mode, baseBenchmark = null) => {
        setWorkloadMode(mode);
        setCustomBenchmark((current) => ({
            ...(current || baseBenchmark || recommendedBenchmark),
            matrix: mode === "matrix" ? current?.matrix?.length ? current.matrix : baseBenchmark?.matrix?.length ? baseBenchmark.matrix : [{ isl: 1024, osl: 128 }] : [],
            concurrency_stages: mode === "matrix" ? current?.concurrency_stages?.length ? current.concurrency_stages : baseBenchmark?.concurrency_stages?.length ? baseBenchmark.concurrency_stages : [{ concurrency: 1, num_requests: 32 }] : [],
            shared_prefix: mode === "shared-prefix" ? current?.shared_prefix || baseBenchmark?.shared_prefix || {
                num_groups: 60, num_prompts_per_group: 5, system_prompt_len: 3000,
                question_len: 256, output_len: 256, enable_multi_turn_chat: false,
                interval: 60, stages: [{ rate: 1, duration: 60 }],
            } : null,
            workload_yaml: mode === "yaml" ? current?.workload_yaml || "load:\n  type: constant\n  stages:\n    - rate: 1\n      duration: 30\napi:\n  type: completion\n  streaming: true\ndata:\n  type: random\n  input_distribution: {min: 1024, max: 1024, mean: 1024, std_dev: 0}\n  output_distribution: {min: 128, max: 128, mean: 128, std_dev: 0}\n" : null,
        }));
    };

    const selectSuiteProfile = (profileId) => {
        setSuiteProfileId(profileId);
        const profile = BUILT_IN_SUITES.find((item) => item.id === profileId);
        setSuiteScenarioIds(profile ? profile.scenarios.map((scenario) => scenario.id) : []);
    };

    const createComparisonArtifacts = async () => {
        if (!comparisonGuides.length) return [];
        if (selectedArtifacts.length !== 1) throw new Error("Select exactly one primary configuration before adding Guide comparisons.");
        const sourceArtifact = selectedArtifacts[0];
        const sourceConfiguration = sourceArtifact.deployable_configuration || {};
        const sourceContent = sourceConfiguration.content || {};
        const sourceDecode = sourceContent.decode || sourceContent.serving || {};
        const clusterRef = sourceConfiguration.provenance?.cluster_ref || {};
        const created = [];
        for (const guideId of comparisonGuides) {
            const guide = catalog.find((item) => item.id === guideId);
            const capability = providers.get(guideId);
            const accelerator = guide?.accelerators?.find((item) => (capability?.accelerators || []).includes(item.id)) || guide?.accelerators?.[0];
            const modelServer = accelerator?.modelServers?.find((item) => (capability?.model_servers || []).includes(item.id)) || accelerator?.modelServers?.[0];
            if (!guide || !accelerator || !modelServer) throw new Error(`No deployable target is available for ${guideId}.`);
            const parameters = comparisonParameters[guideId] || {};
            const replicas = Number(parameters.replicas || sourceDecode.replicaCount || sourceDecode.replicas || 1);
            const tp = Number(parameters.tensorParallelSize || sourceDecode.tensorParallelSize || sourceDecode.tensor_parallel_size || 1);
            const maxModelLen = Number(parameters.maxModelLen || sourceDecode.maxModelLen || sourceDecode.max_model_len || 16384);
            const maxNumSeqs = Number(parameters.maxNumSeqs || sourceDecode.maxNumSeqs || sourceDecode.max_num_seqs || 64);
            const gpuMemoryUtilization = Number(parameters.gpuMemoryUtilization || 0.9);
            const guideVariant = parameters.guideVariant || "";
            const plan = await planGuideDeployment({
                guide: guideId, accelerator: accelerator.id, modelServer: modelServer.id,
                source: { mode: "official" }, model: sharedModel,
                modelSource, modelPath, storageVolumeId,
                replicas, tensorParallelSize: tp, decodeReplicas: replicas, decodeTensorParallelSize: tp,
                maxModelLen, maxNumSeqs, gpuMemoryUtilization, guideVariant,
                runtimeImage, clusterSessionId: clusterRef.session_id,
                environment: { mode: "current", kubernetesMode: "required" },
            });
            if (plan.validation?.status === "invalid" || plan.validation?.errors?.length) throw new Error(`${guideId}: ${(plan.validation.errors || []).join("; ")}`);
            const candidateConfig = {
                schema_version: "1.0", type: guideId === "pd-disaggregation" ? "pd" : "baseline",
                candidate_source: { name: "manual" },
                target: { model: sharedModel, cluster_id: clusterRef.id, cluster_name: clusterRef.name },
                serving: { replicas, tensor_parallel_size: tp, max_model_len: maxModelLen },
                decode: { replicas, tensor_parallel_size: tp, max_model_len: maxModelLen, max_num_seqs: maxNumSeqs },
                custom_parameters: [
                    { target: "decode", kind: "argument", name: "max-num-seqs", value: String(maxNumSeqs) },
                    { target: "decode", kind: "argument", name: "gpu-memory-utilization", value: String(gpuMemoryUtilization) },
                ],
                ...(guideVariant ? { guide_variant: guideVariant } : {}),
                runtime: sourceContent.runtime || { image: runtimeImage, modelSource, mountPath: modelPath, storageVolumeId },
            };
            const rendered = await renderConfiguration(candidateConfig, { guide_ref: guideId, template_ref: plan.source?.files?.[0], guide_source: plan.source, rendered_manifest: plan.plannedDeployment?.content, cluster_ref: clusterRef, deployment: plan.deployment, modelSecret: { mode: "none" } });
            const saved = await saveConfiguration(rendered.deployable_configuration, `${guideId}-comparison-${Date.now()}.yaml`);
            created.push(saved.artifact);
        }
        return created;
    };

    const create = async () => {
        if (busy) return;
        setBusy(true);
        setError("");
        try {
            if (targetMode === "existing") {
                let resolvedTargetId = targetId;
                if (endpointSource === "url") {
                    let normalizedUrl;
                    try {
                        normalizedUrl = new URL(customEndpoint).toString().replace(/\/$/, "");
                    } catch {
                        throw new Error("Enter a valid endpoint URL, including http:// or https://.");
                    }
                    const match = readyDeployments.find((item) => [item.endpoint, item.forwarded_endpoint]
                        .some((endpoint) => String(endpoint || "").replace(/\/$/, "") === normalizedUrl));
                    if (!match) throw new Error("This URL is not linked to a discovered deployment.");
                    resolvedTargetId = match.execution_id;
                }
                if (!resolvedTargetId) throw new Error("Select an available endpoint or enter its URL.");
                const createdRuns = await Promise.all(executionTests.map((test) => createBenchmarkRun({
                    deployment_execution_id: resolvedTargetId,
                    harness: test.benchmark?.harness || effectiveBenchmark.harness,
                    workload: test.benchmark?.workload || effectiveBenchmark.workload,
                    parallelism: Number(test.benchmark?.parallelism ?? effectiveBenchmark.parallelism ?? 1),
                    matrix: test.benchmark?.matrix || effectiveBenchmark.matrix || [],
                    concurrency_stages: test.benchmark?.concurrency_stages || effectiveBenchmark.concurrency_stages || [],
                    warmup_requests: Number(test.benchmark?.warmup_requests ?? effectiveBenchmark.warmup_requests ?? 0),
                    shared_prefix: test.benchmark?.shared_prefix || effectiveBenchmark?.shared_prefix || undefined,
                    workload_yaml: test.benchmark?.workload_yaml || effectiveBenchmark?.workload_yaml || null,
                })));
                window.dispatchEvent(new CustomEvent("prism:evaluation-created", { detail: { benchmarkRuns: createdRuns } }));
                onNavigate("optimization-evaluate");
                return;
            }
            if (!selectedArtifacts.length || selectedClusters.size !== 1) throw new Error("Select one or more setups bound to the same active cluster session.");
            const comparisonArtifacts = await createComparisonArtifacts();
            const evaluationArtifacts = [...selectedArtifacts, ...comparisonArtifacts];
            const suffix = timestampSuffix();
            const namedArtifacts = evaluationArtifacts.map((artifact, index) => ({
                ...artifact,
                deployable_configuration: {
                    ...artifact.deployable_configuration,
                    provenance: {
                        ...(artifact.deployable_configuration?.provenance || {}),
                        deployment_name: deploymentServiceName(deploymentName, artifact, index, suffix),
                    },
                },
            }));
            const createdEvaluation = await createEvaluation({
                name: name.trim(),
                cluster_session_id: cluster.session_id,
                runtime: {
                    http_proxy: "http://proxy.ims.intel.com:911",
                    https_proxy: "http://proxy.ims.intel.com:911",
                    no_proxy: "intel.com,.intel.com,localhost,127.0.0.1",
                },
                compare_configurations: evaluationArtifacts.length > 1,
                benchmark_plans: namedArtifacts.map((selectedArtifact, index) => ({
                    id: `setup-${index + 1}`,
                    configuration_artifact_id: selectedArtifact.artifact_id,
                    deployment_name: selectedArtifact.deployable_configuration.provenance.deployment_name,
                    benchmark: effectiveBenchmark,
                    include_baseline: effectiveBaselines.length > 0 && index === 0,
                    baseline_type: effectiveBaselines[0] || "direct-vllm",
                    baseline_types: index === 0 ? effectiveBaselines : [],
                    preserve_deployment: preserveDeployment,
                    scenarios: executionTests.map((test) => ({ ...test, sla_targets: { ...(test.sla_targets || {}), success_rate_min_percent: minimumSuccessRate } })),
                })),
            });
            window.dispatchEvent(new CustomEvent("prism:evaluation-created", { detail: { workflow: createdEvaluation } }));
            onNavigate("optimization-evaluate");
        } catch (nextError) {
            setError(nextError.message || "Evaluation could not be created");
            window.requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "smooth" }));
        } finally {
            setBusy(false);
        }
    };

    return <section className="compact-evaluation-wizard mx-auto w-full max-w-[1500px] space-y-5 px-6 py-6 text-slate-100 lg:px-8">
        <header className="flex items-center justify-between border-b border-slate-800 pb-5">
            <div>
                <button disabled={editorBusy} onClick={() => onNavigate("optimization-evaluate")} className="mb-3 inline-flex items-center gap-1 text-xs text-slate-400 hover:text-cyan-300"><ArrowLeft className="h-3.5 w-3.5" />Evaluation tasks</button>
                <h1 className="text-2xl font-bold">New Benchmark Task</h1>
                <p className="mt-1 text-xs text-slate-400">Design the complete experiment before deployment starts.</p>
            </div>
        </header>
        {error && <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200"><AlertTriangle className="h-4 w-4" />{error}</div>}
        <ol className="grid grid-cols-4 gap-2">{STEPS.map((label, index) => <li key={label}><button disabled={editorBusy || index > step || (targetMode === "existing" && index === 1)} onClick={() => setStep(index)} className="w-full text-left disabled:cursor-not-allowed"><div className={`h-1.5 rounded-full ${index <= step ? "bg-gradient-to-r from-cyan-400 to-blue-500" : "bg-slate-800"}`} /><p className={`mt-2 truncate text-[9px] font-bold uppercase tracking-wide sm:text-[10px] ${index === step ? "text-cyan-300" : "text-slate-500"}`}>{index + 1}. {label}</p></button></li>)}</ol>
        {loading ? <div className="flex min-h-80 items-center justify-center"><RefreshCw className="h-6 w-6 animate-spin text-cyan-400" /></div> : <div>
            <main className="rounded-2xl border border-slate-800 bg-[#080d17] p-5">
                {step === 0 && <div className="space-y-4">
                    <div className="grid items-end gap-3 lg:grid-cols-[1fr_320px]"><div><h2 className="text-lg font-bold">Evaluation Setup</h2><p className="mt-1 text-[11px] text-slate-500">Choose a target and provide only the shared context it needs.</p></div><label className="text-[11px] text-slate-400">Task name<input className={`${inputClass} h-9`} value={name} onChange={(event) => setName(event.target.value)} /></label></div>
                    <section className="rounded-xl border border-slate-800/80 bg-slate-950/25 p-3"><div className="grid gap-2 md:grid-cols-2"><button type="button" onClick={() => setTargetMode("existing")} className={`rounded-lg border px-3 py-2.5 text-left transition ${targetMode === "existing" ? "border-cyan-400/70 bg-cyan-500/10" : "border-slate-800 bg-slate-950/30 hover:border-slate-700"}`}><span className="text-xs font-semibold">Use existing endpoint</span><span className="mt-0.5 block text-[9px] text-slate-500">Skip deployment design and continue to Benchmark.</span></button><button type="button" onClick={() => setTargetMode("configurations")} className={`rounded-lg border px-3 py-2.5 text-left transition ${targetMode === "configurations" ? "border-cyan-400/70 bg-cyan-500/10" : "border-slate-800 bg-slate-950/30 hover:border-slate-700"}`}><span className="text-xs font-semibold">Design configurations</span><span className="mt-0.5 block text-[9px] text-slate-500">Set shared deployment context, then choose configurations.</span></button></div></section>
                    {targetMode === "existing" ? <section className="rounded-xl border border-slate-800 bg-slate-950/35 p-3"><div className="flex gap-1 rounded-lg bg-slate-900/60 p-1"><button onClick={() => setEndpointSource("discovered")} className={`flex-1 rounded-md px-3 py-1.5 text-[10px] ${endpointSource === "discovered" ? "bg-slate-700 text-white" : "text-slate-500"}`}>Deployed services</button><button onClick={() => setEndpointSource("url")} className={`flex-1 rounded-md px-3 py-1.5 text-[10px] ${endpointSource === "url" ? "bg-slate-700 text-white" : "text-slate-500"}`}>Enter URL</button></div>{endpointSource === "discovered" ? <label className="mt-2 block text-[11px] text-slate-400">Ready endpoint<select className={`${inputClass} h-9`} value={targetId} onChange={(event) => setTargetId(event.target.value)}><option value="">Select an existing service</option>{readyDeployments.map((item) => <option key={item.execution_id} value={item.execution_id}>{item.model} · {item.namespace || "default"} · {item.forwarded_endpoint || item.endpoint}</option>)}</select></label> : <label className="mt-2 block text-[11px] text-slate-400">Endpoint URL<input type="url" className={`${inputClass} h-9`} placeholder="http://model-service.example:8000" value={customEndpoint} onChange={(event) => setCustomEndpoint(event.target.value)} /><span className="mt-1 block text-[9px] text-amber-300">Must match a discovered deployment.</span></label>}</section> : <>
                    <div className="grid grid-cols-2 gap-3">
                        <section className="rounded-xl border border-slate-800 bg-gradient-to-br from-slate-950/70 to-cyan-950/10 p-3">
                            <div className="flex items-center justify-between"><SectionLabel>Environment</SectionLabel><div className="flex items-center gap-2"><span className={`text-[9px] font-semibold ${cluster.session_id ? "text-emerald-300" : "text-amber-300"}`}>{clusterLoading ? "Checking…" : cluster.session_id ? "Connected ✓" : "Required"}</span><button type="button" onClick={() => leaveSetupFor("clusters")} title="Manage clusters" aria-label="Manage clusters" className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 text-slate-400 transition hover:border-cyan-500/50 hover:bg-cyan-500/10 hover:text-cyan-200"><ExternalLink className="h-3.5 w-3.5" /></button></div></div>
                            <label className="mt-2 block text-[11px] text-slate-400">Cluster<select className={`${inputClass} h-9`} value={selectedClusterId} disabled={clusterLoading && !clusters.length} onChange={(event) => setSelectedClusterId(event.target.value)}><option value="">Select a ready cluster</option>{clusters.map((item) => <option key={item.id} value={item.id} disabled={!item.ready}>{item.name} ({item.id}){item.ready ? "" : " — unavailable"}</option>)}</select></label>
                            <div className="mt-2 grid grid-cols-3 divide-x divide-slate-800 rounded-lg bg-slate-950/55 py-1.5 text-center"><div><p className="text-[8px] text-slate-500">Total</p><p className="text-xs font-semibold">{clusterHardware?.gpuCount ?? clusterHardware?.availableGpuCount ?? "—"}</p></div><div><p className="text-[8px] text-slate-500">Available</p><p className="text-xs font-semibold text-emerald-300">{clusterHardware?.usableGpuCount ?? clusterHardware?.availableGpuCount ?? "—"}</p></div><div><p className="text-[8px] text-slate-500">Metrics</p><p className="text-xs font-semibold text-emerald-300">Ready</p></div></div>
                        </section>
                        <section className="rounded-xl border border-slate-800 bg-gradient-to-br from-slate-950/70 to-violet-950/10 p-3">
                            <div className="flex items-center justify-between"><SectionLabel>Model</SectionLabel><span className="text-[9px] text-slate-500">Model Market + Model Cache</span></div>
                            <label className="mt-3 block text-xs text-slate-400">Model ID<input list="evaluation-model-options" className={inputClass} value={sharedModel} placeholder="Organization/model-name" onChange={(event) => setSharedModel(event.target.value)} /><datalist id="evaluation-model-options">{modelOptions.map((item) => <option key={item} value={item} />)}</datalist></label>
                            <div className="mt-3"><div className="flex items-center justify-between"><span className="text-xs text-slate-400">Model Cache Storage</span><div className="flex items-center gap-3"><button type="button" onClick={() => setStorageReloadToken((current) => current + 1)} disabled={!selectedClusterId || storageLoading} className="inline-flex items-center gap-1 text-[10px] text-slate-400 hover:text-cyan-200 disabled:opacity-40"><RefreshCw className={`h-3 w-3 ${storageLoading ? "animate-spin" : ""}`} />Refresh</button><button type="button" onClick={() => leaveSetupFor("model-cache")} className="inline-flex items-center gap-1 text-[10px] text-cyan-300 hover:text-cyan-200">Open Model Cache<ExternalLink className="h-3 w-3" /></button></div></div><StorageVolumeSelect clearable className="mt-1" value={storageVolumeId} onChange={setStorageVolumeId} volumes={storageVolumes} loading={storageLoading} disabled={!selectedClusterId} placeholder="Optional model-cache storage" emptyLabel="No ready Model Cache storage" optionDetail={(volume) => `${volume.kind} · ${volume.capacity}`} />{storageError && <p className="mt-1 text-[10px] text-rose-300">{storageError}</p>}</div>
                            <label className="mt-3 block border-t border-slate-800 pt-3 text-xs text-slate-400">Deployment Name<input className={inputClass} value={deploymentName} placeholder="evaluation-serving" onChange={(event) => setDeploymentName(event.target.value)} /></label>
                        </section>
                    </div>
                    </>}
                </div>}

                {configurationEditor && <div hidden={step !== 1 || targetMode !== 'configurations'}>
                    <EvaluationConfigurationEditor key={configurationEditor.key} sharedContext={sharedContext} editorResources={editorResources} onBusyChange={setEditorBusy} initialGuide={configurationEditor.guideId} initialArtifact={configurationEditor.artifact} busy={editorBusy} onEditSetup={() => setStep(0)} onNavigate={onNavigate} onCancel={() => setConfigurationEditor(null)} onPublished={acceptPublishedConfiguration} />
                </div>}
                {step === 1 && !configurationEditor && <div className="min-w-0 space-y-6">
                    <div className="flex flex-wrap items-end justify-between gap-3"><div><p className="text-[10px] font-bold uppercase tracking-[0.18em] text-cyan-400">Choose a starting point</p><h2 className="mt-1 text-lg font-bold">Configurations <span className="text-sm font-normal text-slate-500">· {selectedArtifacts.length} selected</span></h2><p className="mt-1 text-xs text-slate-400">Create a new configuration from Guide defaults, or reuse one that already matches this evaluation setup.</p></div></div>
                    {configurationNotice && <p role="status" className="rounded-lg border border-cyan-500/20 bg-cyan-500/5 px-3 py-2 text-xs text-cyan-200">{configurationNotice}</p>}
                        <section className="rounded-2xl border border-slate-800 bg-gradient-to-r from-slate-950/80 via-slate-900/60 to-cyan-950/20 p-4"><div className="flex items-center justify-between"><div><p className="text-[9px] font-bold uppercase tracking-[0.18em] text-cyan-400">Evaluation setup</p><h3 className="mt-1 text-sm font-semibold">{sharedModel}</h3></div><button type="button" onClick={() => setStep(0)} title="Edit setup" aria-label="Edit setup" className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-slate-700 text-cyan-300 hover:bg-cyan-500/10"><Pencil className="h-3.5 w-3.5" /></button></div><div className="mt-3 grid gap-2 sm:grid-cols-3"><div className="rounded-xl border border-slate-800 bg-slate-950/55 p-3"><p className="text-[9px] text-slate-500">Cluster</p><p className="mt-1 truncate text-xs font-semibold">{cluster.name || cluster.id || "—"}</p></div><div className="rounded-xl border border-slate-800 bg-slate-950/55 p-3"><p className="text-[9px] text-slate-500">Runtime</p><p className="mt-1 text-xs font-semibold">{sharedRuntime || "—"}</p></div><div className="rounded-xl border border-slate-800 bg-slate-950/55 p-3"><p className="text-[9px] text-slate-500">Image</p><p className="mt-1 truncate text-[10px] text-slate-300" title={runtimeImage}>{runtimeImage || "—"}</p></div></div></section>
                        <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,300px))] items-stretch gap-3">
                            {selectedArtifacts.map((item, index) => { const facts = configurationFacts(item, providers.get(item.deployable_configuration?.provider_ref)); const content = artifactContent(item); const decode = content.decode || content.serving || {}; return <article key={item.artifact_id} className="relative flex min-h-[210px] flex-col rounded-xl border border-slate-700 bg-slate-950/45 p-4">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="min-w-0"><div className="flex flex-wrap items-center gap-1.5"><h3 className="text-xs font-semibold">{String.fromCharCode(65 + index)} · {facts.guide}</h3><Badge tone={index === 0 ? 'info' : 'violet'} size="xs">{index === 0 ? 'Primary' : 'Comparison'}</Badge><span title={configurationSources[item.artifact_id] || "Saved"} className="text-[9px] text-slate-500">Saved</span></div><p className="mt-0.5 text-[10px] text-slate-400">{facts.candidate} · {facts.model}</p></div>
                                    <div className="flex items-center gap-2"><button type="button" onClick={() => editConfiguration(item)} className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-cyan-200"><Pencil className="h-3 w-3" />Edit</button><button type="button" onClick={() => viewYaml(item)} className="rounded-lg border border-slate-700 px-2.5 py-1.5 text-xs text-slate-400">YAML</button><button type="button" aria-label={`Configuration ${String.fromCharCode(65 + index)} actions`} onClick={(event) => { event.stopPropagation(); setOpenMenuId((current) => current === item.artifact_id ? '' : item.artifact_id); }} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800"><Ellipsis className="h-4 w-4" /></button></div>
                                </div>
                                {openMenuId === item.artifact_id && <div onClick={(event) => event.stopPropagation()} className="absolute right-3 top-12 z-20 w-36 rounded-lg border border-slate-700 bg-slate-950 p-1 text-xs shadow-xl"><button disabled={Boolean(cloningArtifactId)} onClick={() => cloneArtifact(item)} className="block w-full rounded px-2 py-1.5 text-left hover:bg-slate-800 disabled:opacity-40">{cloningArtifactId === item.artifact_id ? "Cloning…" : "Clone identical"}</button>{index > 0 && <button onClick={() => { setArtifactIds((current) => [item.artifact_id, ...current.filter((id) => id !== item.artifact_id)]); setTemplate(item.deployable_configuration?.provider_ref || template); setOpenMenuId(''); }} className="block w-full rounded px-2 py-1.5 text-left hover:bg-slate-800">Use as Primary</button>}<button onClick={() => { setArtifactIds((current) => current.filter((id) => id !== item.artifact_id)); setOpenMenuId(''); }} className="block w-full rounded px-2 py-1.5 text-left text-rose-300 hover:bg-rose-500/10">Remove from task</button></div>}
                                <dl className="mt-auto grid grid-cols-2 gap-x-4 gap-y-2 border-t border-slate-800 pt-3 text-[10px]">{[
                                    ['Topology', facts.topology], ['Accelerators', facts.gpu || '—'],
                                    ['Max context', decode.maxModelLen || decode.max_model_len || content.model?.maxModelLen ? Number(decode.maxModelLen || decode.max_model_len || content.model?.maxModelLen).toLocaleString() : '—'],
                                    ['Max sequences', decode.maxNumSeqs || decode.max_num_seqs || content.customParameters?.find((parameter) => parameter.name === 'max-num-seqs')?.value || '—'],
                                    ['Block size', facts.blockSize || 'Guide default'],
                                ].map(([label, value]) => <div key={label}><dt className="text-[9px] text-slate-500">{label}</dt><dd className="mt-0.5 font-medium text-slate-200">{value}</dd></div>)}</dl>
                            </article>; })}
                            <button type="button" onClick={() => openConfiguration(template)} className="group flex min-h-[104px] items-center justify-center gap-4 self-start rounded-xl border border-cyan-400/60 bg-gradient-to-br from-cyan-500/20 via-cyan-500/10 to-blue-500/10 px-5 py-4 text-left text-sm font-bold text-cyan-100 shadow-[0_0_24px_rgba(34,211,238,0.10)] transition hover:-translate-y-0.5 hover:border-cyan-300 hover:from-cyan-500/30 hover:to-blue-500/20 hover:shadow-[0_8px_30px_rgba(34,211,238,0.18)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-300"><span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-cyan-300 text-slate-950 shadow-lg shadow-cyan-950/30 transition group-hover:scale-105"><Plus className="h-5 w-5" /></span><span><span className="block">{selectedArtifacts.length ? 'Add another configuration' : 'Create Configuration'}</span><span className="mt-1 block text-[10px] font-medium text-cyan-100/70">Build a new configuration from Guide defaults</span></span></button>
                        </div>
                        <details className="group rounded-xl border border-slate-800 bg-slate-950/25 p-4"><summary className="flex cursor-pointer list-none items-center justify-between"><div className="flex items-center gap-2"><Code2 className="h-4 w-4 text-cyan-300" /><div><h3 className="text-xs font-bold text-slate-100">Choose existing configurations <span className="font-normal text-slate-500">· {compatibleSavedArtifacts.length}</span></h3><p className="mt-0.5 text-[9px] text-slate-500">Select from configurations matching this evaluation setup.</p></div></div><ChevronDown className="h-4 w-4 text-cyan-300 transition group-open:rotate-180" /></summary><div className="mt-3 h-64 space-y-2 overflow-y-auto overscroll-contain pr-1">{compatibleSavedArtifacts.length ? compatibleSavedArtifacts.map((item) => { const facts = configurationFacts(item, providers.get(item.deployable_configuration?.provider_ref)); const selected = artifactIds.includes(item.artifact_id); return <div key={item.artifact_id} className={`flex items-center gap-2 rounded-xl border p-2.5 ${selected ? "border-cyan-400/50 bg-cyan-400/[0.08]" : "border-slate-800 bg-slate-950/35"}`}><button type="button" onClick={() => selectSavedConfiguration(item.artifact_id)} className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:opacity-40"><span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${selected ? "border-cyan-400 bg-cyan-400 text-slate-950" : "border-slate-600"}`}>{selected && <Check className="h-3.5 w-3.5" />}</span><span className="min-w-0 flex-1"><span className="block truncate font-mono text-[10px] font-semibold text-cyan-200">{item.configuration_file?.file_name || item.artifact_id}</span><span className="mt-1 block text-[9px] text-slate-500">{facts.guide} · {facts.topology} · {facts.model} · {artifactCluster(item).name || "Unknown cluster"}</span></span></button><button type="button" onClick={() => editConfiguration(item)} className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 px-2 py-1.5 text-[9px] text-slate-400 hover:text-cyan-200"><Pencil className="h-3 w-3" />Edit</button><button type="button" onClick={() => viewYaml(item)} className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 px-2 py-1.5 text-[9px] text-slate-400 hover:text-cyan-200"><Code2 className="h-3 w-3" />Edit YAML</button><button type="button" title="Delete deployed configuration" aria-label={`Delete ${item.configuration_file?.file_name || item.artifact_id}`} onClick={() => removeArtifact(item)} className="shrink-0 rounded-lg border border-red-500/25 p-1.5 text-red-300 hover:bg-red-500/10"><Trash2 className="h-3 w-3" /></button></div>; }) : <p className="flex h-full items-center justify-center rounded-lg border border-dashed border-slate-700 text-center text-xs text-slate-500">No saved configurations.</p>}</div></details>
                        {selectedArtifacts.length > 0 && <details open className="group rounded-xl border border-violet-500/25 bg-violet-500/[0.04] p-4"><summary className="flex cursor-pointer list-none items-center justify-between"><div className="flex items-center gap-2"><GitCompareArrows className="h-4 w-4 text-violet-300" /><div><h3 className="text-xs font-bold text-slate-100">Comparison Plan</h3><p className="mt-0.5 text-[9px] text-slate-500">Add Guide variants for a fair comparison. Model, cluster, runtime image, and benchmark stay shared.</p></div></div><ChevronDown className="h-4 w-4 text-violet-300 transition group-open:rotate-180" /></summary><div className="mt-3">{selectedArtifacts.length !== 1 && <p className="mt-3 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2 text-[9px] text-amber-200">Select exactly one primary configuration to add Guide comparisons.</p>}<div className="mt-3 grid gap-2 md:grid-cols-2">{comparisonGuideOptions.map((guide) => { const selected = comparisonGuides.includes(guide.id); const editing = editingComparisonGuide === guide.id; const facts = configurationFacts(selectedArtifacts[0], providers.get(selectedArtifacts[0].deployable_configuration?.provider_ref)); return <div key={guide.id} className={`rounded-lg border p-3 ${selected ? "border-violet-500/40 bg-violet-500/10" : "border-slate-800"}`}><div className="flex items-center gap-2"><input type="checkbox" disabled={selectedArtifacts.length !== 1} checked={selected} onChange={() => toggleComparisonGuide(guide.id)} className="accent-violet-400" /><button type="button" disabled={selectedArtifacts.length !== 1} onClick={() => toggleComparisonGuide(guide.id)} className="min-w-0 flex-1 text-left disabled:opacity-40"><span className="block text-xs font-semibold">{guide.label || guide.id}</span><span className="mt-0.5 block text-[9px] text-slate-500">Same shared context · {facts.topology}</span></button><button type="button" disabled={selectedArtifacts.length !== 1} title="Edit Guide comparison parameters" aria-label={`Edit ${guide.label || guide.id} parameters`} onClick={() => setEditingComparisonGuide(editing ? "" : guide.id)} className="rounded-lg border border-slate-700 p-1.5 text-cyan-300 disabled:opacity-35"><SlidersHorizontal className="h-3.5 w-3.5" /></button></div>{editing && <div className="mt-3 grid gap-2 border-t border-slate-800 pt-3 sm:grid-cols-2 lg:grid-cols-3"><label className="text-[9px] uppercase text-slate-500">Replicas<input type="number" min="1" className={inputClass} value={comparisonParameters[guide.id]?.replicas ?? facts.replicas ?? 1} onChange={(event) => updateComparisonParameter(guide.id, "replicas", event.target.value)} /></label><label className="text-[9px] uppercase text-slate-500">Tensor Parallel<input type="number" min="1" className={inputClass} value={comparisonParameters[guide.id]?.tensorParallelSize ?? facts.tp ?? 1} onChange={(event) => updateComparisonParameter(guide.id, "tensorParallelSize", event.target.value)} /></label><label className="text-[9px] uppercase text-slate-500">Max model length<input type="number" min="1" className={inputClass} value={comparisonParameters[guide.id]?.maxModelLen ?? 16384} onChange={(event) => updateComparisonParameter(guide.id, "maxModelLen", event.target.value)} /></label><label className="text-[9px] uppercase text-slate-500">Max sequences<input type="number" min="1" className={inputClass} value={comparisonParameters[guide.id]?.maxNumSeqs ?? 64} onChange={(event) => updateComparisonParameter(guide.id, "maxNumSeqs", event.target.value)} /></label><label className="text-[9px] uppercase text-slate-500">Memory utilization<input type="number" min="0.1" max="1" step="0.01" className={inputClass} value={comparisonParameters[guide.id]?.gpuMemoryUtilization ?? 0.9} onChange={(event) => updateComparisonParameter(guide.id, "gpuMemoryUtilization", event.target.value)} /></label><label className="text-[9px] uppercase text-slate-500">Guide variant<select className={inputClass} value={comparisonParameters[guide.id]?.guideVariant ?? providers.get(guide.id)?.variants?.[0] ?? ''} onChange={(event) => updateComparisonParameter(guide.id, "guideVariant", event.target.value)}><option value="">Guide default</option>{(providers.get(guide.id)?.variants || []).map((variant) => <option key={variant} value={variant}>{variant}</option>)}</select></label></div>}</div>; })}<label className={`flex cursor-pointer items-start gap-2 rounded-lg border p-3 ${includeRawVllm ? "border-amber-500/40 bg-amber-500/10" : "border-slate-800"}`}><input type="checkbox" checked={includeRawVllm} onChange={() => setIncludeRawVllm((current) => !current)} className="mt-0.5 accent-amber-400" /><span><span className="block text-xs font-semibold">Raw vLLM</span><span className="mt-0.5 block text-[9px] text-slate-500">Plain vLLM reference using the same shared context.</span></span></label></div></div></details>}
                        {selectedArtifacts.length > 1 && <section className="rounded-xl border border-slate-800 p-4"><div className="flex items-center gap-2"><GitCompareArrows className="h-4 w-4 text-violet-300" /><h3 className="text-xs font-bold">Configuration Differences</h3></div><div className="mt-3 overflow-x-auto"><table className="w-full text-left text-[10px]"><thead className="text-slate-500"><tr><th className="py-2">Parameter</th>{artifactSummaries.map((_, index) => <th key={index}>Configuration {String.fromCharCode(65 + index)}</th>)}</tr></thead><tbody className="divide-y divide-slate-800"><tr><td className="py-2 text-slate-500">Guide</td>{artifactSummaries.map((item, index) => <td key={index}>{item.guide}</td>)}</tr><tr><td className="py-2 text-slate-500">Model</td>{artifactSummaries.map((item, index) => <td key={index}>{item.model}</td>)}</tr><tr><td className="py-2 text-slate-500">Topology</td>{artifactSummaries.map((item, index) => <td key={index}>{item.topology}</td>)}</tr><tr><td className="py-2 text-slate-500">Accelerators</td>{selectedArtifacts.map((item, index) => <td key={index}>{configurationFacts(item, providers.get(item.deployable_configuration?.provider_ref)).gpu || '—'}</td>)}</tr></tbody></table></div><p className="mt-3 text-[10px] text-slate-500">Shared settings are collapsed.</p></section>}
                </div>}

                {step === 2 && <BenchmarkInputs
                    name={name}
                    setName={setName}
                    selectedArtifacts={selectedArtifacts}
                    suiteProfileId={suiteProfileId}
                    selectSuiteProfile={selectSuiteProfile}
                    suiteScenarioIds={suiteScenarioIds}
                    setSuiteScenarioIds={setSuiteScenarioIds}
                    suiteDefaults={suiteDefaults}
                    setSuiteDefaults={setSuiteDefaults}
                    benchmark={effectiveBenchmark}
                    setBenchmark={setCustomBenchmark}
                    workloadMode={workloadMode}
                    selectWorkloadMode={selectWorkloadMode}
                />}

                {step === -1 && <div className="space-y-5">
                    <div><h2 className="text-lg font-bold">Benchmark tests</h2><p className="mt-1 text-xs text-slate-400">Select one or more workloads. Every selected test runs against every configuration and required reference using identical traffic.</p></div>
                    <SectionLabel>Tests</SectionLabel>
                    <div className="space-y-3">{(customizeBenchmark ? tests : recommendedTests).map((test, index) => { const selected = customizeBenchmark || selectedTestIds.includes(test.id); return <article key={test.id} className={`rounded-xl border p-4 ${selected ? "border-cyan-500/25 bg-cyan-500/[0.04]" : "border-slate-800 bg-slate-950/30 opacity-65"}`}><div className="flex items-start gap-3"><button type="button" disabled={customizeBenchmark} onClick={() => setSelectedTestIds((current) => current.includes(test.id) ? current.filter((id) => id !== test.id) : [...current, test.id])} className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-xs font-bold ${selected ? "border-cyan-400 bg-cyan-400 text-slate-950" : "border-slate-600 text-slate-500"}`}>{selected ? <Check className="h-4 w-4" /> : index + 1}</button><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-bold">{test.name}</h3><span className="text-[9px] uppercase text-cyan-300">{index === 0 ? "Recommended" : "Guide test"}</span></div><p className="mt-1 text-xs leading-5 text-slate-400">{test.description}</p><p className="mt-3 text-[10px] text-slate-300">{benchmarkLabel(test.benchmark)}</p></div></div></article>; })}</div>
                    {!customizeBenchmark && !tests.length && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">Select at least one test before continuing.</div>}
                    <button onClick={() => customizeBenchmark ? setCustomizeBenchmark(false) : enableBenchmarkCustomization()} className="inline-flex items-center gap-2 text-xs text-cyan-300"><Settings2 className="h-3.5 w-3.5" />Replace selected tests with one custom benchmark<ChevronDown className={`h-3.5 w-3.5 transition ${customizeBenchmark ? "rotate-180" : ""}`} /></button>
                    {customizeBenchmark && customBenchmark && <div className="space-y-4 rounded-xl border border-slate-700 bg-slate-950/40 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2"><div><SectionLabel>Advanced benchmark options</SectionLabel><p className="mt-1 text-[10px] text-slate-500">This creates one custom test and temporarily replaces all selected Guide tests. Close customization to restore the selected Guide tests.</p></div><button onClick={() => { const next = structuredClone(recommendedBenchmark || benchmarkFor(provider)); setCustomBenchmark(next); setWorkloadMode(benchmarkWorkloadMode(next)); }} className="text-[10px] text-cyan-300">Reset to Guide defaults</button></div>
                        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
                            <label className="text-xs text-slate-400">Benchmark runner<select className={inputClass} value={customBenchmark.harness} onChange={(event) => setCustomBenchmark((current) => ({ ...current, harness: event.target.value }))}><option>inference-perf</option><option>guidellm</option><option>vllm-benchmark</option></select></label>
                            <label className="text-xs text-slate-400">Traffic profile<input className={inputClass} value={customBenchmark.workload || ""} onChange={(event) => setCustomBenchmark((current) => ({ ...current, workload: event.target.value }))} /></label>
                            <label className="text-xs text-slate-400">Traffic workers<input type="number" min="1" max="128" className={inputClass} value={customBenchmark.parallelism ?? 1} onChange={(event) => setCustomBenchmark((current) => ({ ...current, parallelism: Number(event.target.value) }))} /></label>
                            <label className="text-xs text-slate-400">Timeout (seconds)<input type="number" min="1" className={inputClass} value={customBenchmark.wait_timeout_seconds ?? 7200} onChange={(event) => setCustomBenchmark((current) => ({ ...current, wait_timeout_seconds: Number(event.target.value) }))} /></label>
                            <label className="text-xs text-slate-400">Warm-up requests<input type="number" min="0" max="50" className={inputClass} value={customBenchmark.warmup_requests ?? 0} onChange={(event) => setCustomBenchmark((current) => ({ ...current, warmup_requests: Number(event.target.value) }))} /></label>
                        </div>
                        <div className="grid gap-3 md:grid-cols-2">
                            <label className="text-xs text-slate-400">Accelerator DRA profile<input className={inputClass} value={customBenchmark.accelerator_profile || ""} placeholder="Auto from Setup" onChange={(event) => setCustomBenchmark((current) => ({ ...current, accelerator_profile: event.target.value || null }))} /></label>
                            <label className="text-xs text-slate-400">Workload StorageClass<input className={inputClass} value={customBenchmark.storage_class_name || ""} placeholder="Auto from cluster" onChange={(event) => setCustomBenchmark((current) => ({ ...current, storage_class_name: event.target.value || null }))} /></label>
                        </div>
                        <div><SectionLabel>Workload generator</SectionLabel><div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">{[["profile", "Traffic profile"], ["matrix", "ISL × OSL matrix"], ["shared-prefix", "Shared-prefix rate ramp"], ["yaml", "Custom YAML"]].map(([key, label]) => <button key={key} onClick={() => selectWorkloadMode(key)} className={`rounded-lg border px-3 py-2 text-left text-[10px] ${workloadMode === key ? "border-cyan-400 bg-cyan-500/10 text-cyan-200" : "border-slate-800 text-slate-400"}`}>{label}</button>)}</div></div>
                        {workloadMode === "matrix" && <div className="grid gap-4 lg:grid-cols-2"><div><div className="flex items-center justify-between"><SectionLabel>Input / output token points</SectionLabel><button onClick={() => setCustomBenchmark((current) => ({ ...current, matrix: [...(current.matrix || []), { isl: 1024, osl: 128 }] }))} className="text-[10px] text-cyan-300">+ Add point</button></div><div className="mt-2 space-y-2">{(customBenchmark.matrix || []).map((point, index) => <div key={index} className="flex gap-2"><input aria-label={`Input tokens ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={point.isl} onChange={(event) => setCustomBenchmark((current) => ({ ...current, matrix: current.matrix.map((item, itemIndex) => itemIndex === index ? { ...item, isl: Number(event.target.value) } : item) }))} /><input aria-label={`Output tokens ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={point.osl} onChange={(event) => setCustomBenchmark((current) => ({ ...current, matrix: current.matrix.map((item, itemIndex) => itemIndex === index ? { ...item, osl: Number(event.target.value) } : item) }))} /><button onClick={() => setCustomBenchmark((current) => ({ ...current, matrix: current.matrix.filter((_, itemIndex) => itemIndex !== index) }))} className="text-slate-500 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button></div>)}</div></div><div><div className="flex items-center justify-between"><SectionLabel>Concurrency stages</SectionLabel><button onClick={() => setCustomBenchmark((current) => ({ ...current, concurrency_stages: [...(current.concurrency_stages || []), { concurrency: 1, num_requests: 32 }] }))} className="text-[10px] text-cyan-300">+ Add stage</button></div><div className="mt-2 space-y-2">{(customBenchmark.concurrency_stages || []).map((stage, index) => <div key={index} className="flex gap-2"><input aria-label={`Concurrency ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={stage.concurrency} onChange={(event) => setCustomBenchmark((current) => ({ ...current, concurrency_stages: current.concurrency_stages.map((item, itemIndex) => itemIndex === index ? { ...item, concurrency: Number(event.target.value) } : item) }))} /><input aria-label={`Requests ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={stage.num_requests} onChange={(event) => setCustomBenchmark((current) => ({ ...current, concurrency_stages: current.concurrency_stages.map((item, itemIndex) => itemIndex === index ? { ...item, num_requests: Number(event.target.value) } : item) }))} /><button onClick={() => setCustomBenchmark((current) => ({ ...current, concurrency_stages: current.concurrency_stages.filter((_, itemIndex) => itemIndex !== index) }))} className="text-slate-500 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button></div>)}</div></div></div>}
                        {workloadMode === "shared-prefix" && <div className="space-y-3"><div className="grid gap-3 md:grid-cols-3">{[["num_groups", "Prefix groups"], ["num_prompts_per_group", "Requests / group"], ["system_prompt_len", "Shared prefix tokens"], ["question_len", "Unique question tokens"], ["output_len", "Output tokens"], ["interval", "Poisson interval"]].map(([key, label]) => <label key={key} className="text-xs text-slate-400">{label}<input type="number" min="1" className={inputClass} value={customBenchmark.shared_prefix?.[key] ?? 1} onChange={(event) => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, [key]: Number(event.target.value) } }))} /></label>)}</div><label className="flex items-center gap-2 text-xs text-slate-400"><input type="checkbox" checked={Boolean(customBenchmark.shared_prefix?.enable_multi_turn_chat)} onChange={(event) => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, enable_multi_turn_chat: event.target.checked } }))} />Enable multi-turn chat</label><div><div className="flex items-center justify-between"><SectionLabel>Rate stages</SectionLabel><button onClick={() => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, stages: [...(current.shared_prefix?.stages || []), { rate: 1, duration: 60 }] } }))} className="text-[10px] text-cyan-300">+ Add stage</button></div><div className="mt-2 space-y-2">{(customBenchmark.shared_prefix?.stages || []).map((stage, index) => <div key={index} className="flex gap-2"><input aria-label={`Rate ${index + 1}`} type="number" min="0" step="0.1" className={`${inputClass} mt-0`} value={stage.rate} onChange={(event) => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, stages: current.shared_prefix.stages.map((item, itemIndex) => itemIndex === index ? { ...item, rate: Number(event.target.value) } : item) } }))} /><input aria-label={`Duration ${index + 1}`} type="number" min="1" className={`${inputClass} mt-0`} value={stage.duration} onChange={(event) => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, stages: current.shared_prefix.stages.map((item, itemIndex) => itemIndex === index ? { ...item, duration: Number(event.target.value) } : item) } }))} /><button onClick={() => setCustomBenchmark((current) => ({ ...current, shared_prefix: { ...current.shared_prefix, stages: current.shared_prefix.stages.filter((_, itemIndex) => itemIndex !== index) } }))} className="text-slate-500 hover:text-rose-300"><Trash2 className="h-4 w-4" /></button></div>)}</div></div></div>}
                        {workloadMode === "yaml" && <label className="block text-xs text-slate-400">Editable traffic YAML<textarea value={customBenchmark.workload_yaml || ""} onChange={(event) => setCustomBenchmark((current) => ({ ...current, workload_yaml: event.target.value }))} spellCheck={false} className="mt-2 h-64 w-full resize-y rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-[10px] leading-5 text-slate-300 outline-none focus:border-cyan-500" /></label>}
                        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-[10px] text-amber-100">Matrix, shared-prefix, and YAML modes are mutually exclusive. The selected custom workload is applied consistently to every selected setup and reference.</div>
                    </div>}
                                        <div className="rounded-xl border border-slate-800 p-4"><SectionLabel>SLO / validity</SectionLabel><label className="mt-3 block text-xs text-slate-400">Minimum success rate (%)<input type="number" min="0" max="100" step="0.1" className={inputClass} value={minimumSuccessRate} onChange={(event) => setMinimumSuccessRate(Number(event.target.value))} /></label></div>

                    <div className="rounded-xl border border-slate-800 p-4"><div className="flex items-center justify-between"><div><SectionLabel>Run matrix preview</SectionLabel><p className="mt-1 text-[10px] text-slate-500">The same selected tests apply to every configuration and reference.</p></div><span className="text-xs font-bold text-cyan-200">{runMatrix.length} runs</span></div><div className="mt-3 max-h-52 overflow-auto rounded-lg border border-slate-800"><table className="w-full text-left text-[10px]"><thead className="sticky top-0 bg-slate-950 text-slate-500"><tr><th className="px-3 py-2">#</th><th className="px-3 py-2">Configuration</th><th className="px-3 py-2">Test</th><th className="px-3 py-2">Type</th></tr></thead><tbody className="divide-y divide-slate-800">{runMatrix.map((row, index) => <tr key={`${row.configuration}-${row.test}-${index}`}><td className="px-3 py-2 text-slate-600">{index + 1}</td><td className="px-3 py-2">{row.configuration}</td><td className="px-3 py-2 text-slate-400">{row.test}</td><td className="px-3 py-2 text-cyan-300">{row.type}</td></tr>)}</tbody></table></div></div>
                </div>}

                {step === 3 && <div className="space-y-5">
                    <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-bold">Review</h2><p className="mt-1 text-xs text-slate-400">Review the complete Evaluation Plan before execution.</p></div><div className="flex gap-2"><button type="button" onClick={() => setStep(1)} className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-cyan-200">Edit configurations</button><button type="button" onClick={() => setStep(2)} className="rounded-lg border border-slate-700 px-3 py-2 text-xs text-cyan-200">Edit benchmark</button></div></div>
                    <section className="rounded-2xl border border-cyan-500/30 bg-gradient-to-br from-cyan-500/[0.10] via-slate-950/60 to-violet-500/[0.08] p-5"><div className="flex flex-wrap items-start justify-between gap-4"><div><SectionLabel>Experiment preview</SectionLabel><h3 className="mt-1 text-base font-bold text-cyan-100">What this evaluation will answer</h3><p className="mt-1 max-w-3xl text-xs leading-5 text-slate-400">Measure where throughput stops scaling, how tail latency changes under pressure, and whether each configuration meets the selected success-rate target.</p></div><span className="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-3 py-1 text-xs font-bold text-cyan-200">{runCount} measured cases</span></div><div className="mt-4 grid gap-3 md:grid-cols-3"><div className="rounded-xl border border-slate-700/70 bg-slate-950/50 p-3"><p className="text-[9px] uppercase tracking-wide text-slate-500">Load curve</p><div className="mt-2 flex flex-wrap gap-1.5">{loadLevels.map((level) => <span key={level} className="rounded-md border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[10px] font-semibold text-cyan-200">{level}</span>)}</div><p className="mt-2 text-[9px] text-slate-500">{loadLevels.length} measured load levels; five are provided by default for profile workloads.</p></div><div className="rounded-xl border border-slate-700/70 bg-slate-950/50 p-3"><p className="text-[9px] uppercase tracking-wide text-slate-500">Outputs</p><p className="mt-2 text-xs font-semibold text-slate-200">Throughput · TTFT P95 · ITL · success rate</p><p className="mt-2 text-[9px] text-slate-500">Results form comparable performance and capacity curves rather than isolated points.</p></div><div className="rounded-xl border border-slate-700/70 bg-slate-950/50 p-3"><p className="text-[9px] uppercase tracking-wide text-slate-500">Execution</p><p className="mt-2 text-xs font-semibold text-slate-200">Sequential · {minimumSuccessRate}% minimum success</p><p className="mt-2 text-[9px] text-slate-500">Same model, cluster, runtime and traffic shape across comparison arms.</p></div></div></section>
                    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">{[
                        ["Evaluation", `${providers.get(template)?.label || template} · ${selectedGoal?.label || "—"}`, true],
                        ["Shared Context", `${cluster.name || cluster.id || "Not bound"} · ${sharedModel || "—"} · ${sharedRuntime || "—"}`, true],
                        ["Target", targetMode === "existing" ? (readyDeployments.find((item) => item.execution_id === targetId)?.forwarded_endpoint || customEndpoint || "Existing endpoint") : selectedArtifacts.map((item, index) => `${String.fromCharCode(65 + index)} · ${configurationSummary(item, providers.get(item.deployable_configuration?.provider_ref)).guide}`).join(" · "), true],
                        ["References", targetMode === "existing" ? "Not applicable" : baselines.length ? baselines.map(comparisonName).join(" · ") : "None required", "auto"],
                        ["Benchmark", tests.map((item) => item.name).join(" · "), true],
                        ["Execution", `${runCount} runs · sequential`, true],
                    ].map(([label, value, state]) => <div key={label} className="rounded-xl border border-slate-800 bg-slate-950/40 p-4"><div className="flex items-center justify-between gap-3"><SectionLabel>{label}</SectionLabel>{state === "auto" ? <span className="text-[9px] text-emerald-300">Auto</span> : <Check className="h-3.5 w-3.5 text-emerald-300" />}</div><p className="mt-2 text-xs leading-5 text-slate-200">{value}</p></div>)}</div>
                    {selectedArtifacts.length > 1 && <div className="rounded-xl border border-slate-800 p-4"><div className="flex items-center gap-2"><GitCompareArrows className="h-4 w-4 text-violet-300" /><h3 className="text-sm font-bold">Configuration Differences</h3></div><div className="mt-3 overflow-x-auto"><table className="w-full text-left text-[10px]"><thead className="text-slate-500"><tr><th className="py-2">Parameter</th>{artifactSummaries.map((_, index) => <th key={index}>Config {String.fromCharCode(65 + index)}</th>)}</tr></thead><tbody className="divide-y divide-slate-800"><tr><td className="py-2 text-slate-500">Guide</td>{artifactSummaries.map((item, index) => <td key={index}>{item.guide}</td>)}</tr><tr><td className="py-2 text-slate-500">Topology</td>{artifactSummaries.map((item, index) => <td key={index}>{item.topology}</td>)}</tr><tr><td className="py-2 text-slate-500">GPU Budget</td>{selectedArtifacts.map((item, index) => <td key={index}>{configurationFacts(item, providers.get(item.deployable_configuration?.provider_ref)).gpu || "—"}</td>)}</tr></tbody></table></div></div>}
                    <div className="rounded-xl border border-slate-800 p-4"><h3 className="text-sm font-bold">Comparison Validity</h3><div className="mt-3 grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">{Object.entries({ "Same Cluster": parity.cluster, "Same Model": parity.model, "Same Runtime": parity.runtime, "Same Workload": true, "Same Load": true }).map(([label, valid]) => <span key={label} className="flex items-center justify-between rounded-lg bg-slate-950/50 px-3 py-2"><span className="text-slate-400">{label}</span><span className={valid ? "text-emerald-300" : "text-amber-300"}>{valid ? "✓" : "⚠"}</span></span>)}</div></div>
                    <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.05] p-4"><h3 className="text-sm font-bold text-emerald-200">Validation</h3><ul className="mt-3 grid gap-2 text-xs text-slate-300 md:grid-cols-2"><li>✓ Guide capability is deployable</li><li>✓ Setup is cluster-bound</li><li>✓ Workload is shared across setups</li><li>✓ Saved execution configuration</li>{validation.map((item) => <li key={item}>✓ {item}</li>)}</ul></div>
                    <div className="rounded-xl border border-slate-800 p-4"><div className="flex items-center justify-between"><div><h3 className="text-sm font-bold">Run Matrix</h3><p className="mt-1 text-[10px] text-slate-500">Frozen when Start Evaluation is pressed · sequential · minimum success {minimumSuccessRate}%</p></div><span className="text-xs font-bold text-cyan-200">{runMatrix.length} runs</span></div><div className="mt-3 max-h-60 overflow-auto"><table className="w-full text-left text-[10px]"><thead className="text-slate-500"><tr><th className="py-2">#</th><th>Configuration</th><th>Test</th><th>Type</th></tr></thead><tbody className="divide-y divide-slate-800">{runMatrix.map((row, index) => <tr key={`review-${row.configuration}-${row.test}-${index}`}><td className="py-2 text-slate-600">{index + 1}</td><td>{row.configuration}</td><td className="text-slate-400">{row.test}</td><td className="text-cyan-300">{row.type}</td></tr>)}</tbody></table></div></div>
                    <details className="rounded-xl border border-slate-800 p-4"><summary className="cursor-pointer text-xs text-cyan-300">View Generated Plan</summary><div className="mt-3 grid gap-3 text-[10px] text-slate-400 md:grid-cols-2"><div><SectionLabel>Comparison arms</SectionLabel><p className="mt-2 leading-5">{arms.join(" · ") || "Setup only"}</p></div><div><SectionLabel>Evidence</SectionLabel><p className="mt-2 leading-5">{evidence.join(" · ")}</p></div></div></details>
                </div>}
            </main>
        </div>}
        <Modal isOpen={Boolean(yamlArtifact)} onClose={() => setYamlArtifact(null)} title="Deployment Configuration YAML" subtitle={yamlArtifact?.configuration_file?.file_name || yamlArtifact?.artifact_id || ""} size="xl" footer={<><Button variant="secondary" onClick={() => setYamlArtifact(null)}>Cancel</Button><Button disabled={yamlLoading || yamlSaving || !yamlText.trim()} onClick={saveEditedYaml}>{yamlSaving ? "Saving…" : "Save YAML"}</Button></>}>
            {yamlLoading ? <div className="flex h-72 items-center justify-center"><RefreshCw className="h-5 w-5 animate-spin text-cyan-300" /></div> : <textarea aria-label="Editable deployment YAML" value={yamlText} onChange={(event) => setYamlText(event.target.value)} spellCheck={false} className="h-[60vh] w-full resize-none rounded-xl border border-slate-700 bg-black/35 p-4 font-mono text-[10px] leading-5 text-slate-300 outline-none focus:border-cyan-500" />}
        </Modal>
        {!(step === 1 && configurationEditor) && <footer className="sticky bottom-3 z-30 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/95 p-3 shadow-2xl backdrop-blur">
            <p className={`text-xs ${error ? "text-rose-300" : busy ? "text-cyan-300" : "text-amber-300"}`}>{error || (busy ? "Creating evaluation and scheduling deployment…" : step === 0 ? (!canContinue && (targetMode === "existing" ? "Select an endpoint" : `Required: ${setupIssues.join(" · ")}`)) : step === 1 ? (!canContinue && "Add or select a valid configuration") : step === 2 ? (canContinue ? `${tests.length ? runCount / tests.length : 0} targets × ${tests.length} tests = ${runCount} runs · Sequential` : "Benchmark Plan has no selected tests") : `Ready to run · ${runCount} benchmark runs`)}</p>
            <div className="flex flex-wrap items-center gap-2">
            {targetMode === "configurations" && step >= 2 && <label className="mr-2 inline-flex items-center gap-2 text-xs text-slate-300"><input type="checkbox" checked={preserveDeployment} onChange={(event) => setPreserveDeployment(event.target.checked)} />Reuse successful deployment</label>}
            {step > 0 && <button onClick={() => setStep((current) => targetMode === "existing" && current === 2 ? 0 : current - 1)} className="inline-flex h-9 items-center gap-1 rounded-lg border border-slate-700 px-4 text-xs"><ChevronLeft className="h-4 w-4" />Back</button>}
            {step < 3 ? <button disabled={!canContinue} onClick={continueWizard} className="inline-flex h-9 items-center gap-1 rounded-lg bg-cyan-400 px-4 text-xs font-bold text-slate-950 disabled:opacity-40">{step === 0 && configurationEditor && targetMode === "configurations" ? "Return to configuration" : "Continue"}<ChevronRight className="h-4 w-4" /></button> : <button disabled={busy} onClick={create} className="inline-flex h-9 min-w-36 items-center justify-center gap-2 rounded-lg bg-cyan-400 px-4 text-xs font-bold text-slate-950 disabled:cursor-wait disabled:opacity-70">{busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}{busy ? "Creating…" : "Start Evaluation"}</button>}
            </div>
        </footer>}
    </section>;
}
