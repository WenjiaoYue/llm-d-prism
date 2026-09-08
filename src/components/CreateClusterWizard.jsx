// Multi-step "Create Cluster" wizard.
//
// See specs/changes/cluster-creation-wizard-design.md for the full design.
// Step 1 creates the cluster immediately (so Step 2-4 have a real
// `cluster_id` to attach kubeconfig-backed operations to); Step 2/3 PATCH
// the cluster's proxy/version-pin settings; Step 4 (optional) prewarms a
// Model Cache entry by: creating a standalone HF_TOKEN secret, creating or
// selecting a Storage volume, then creating a Model Cache entry that
// references that secret via the existing `existing-secret` token source
// (no new token source mode -- see section 4.4 of the design doc).
import { useEffect, useMemo, useRef, useState } from 'react';
import {
    AlertTriangle,
    ArrowRight,
    Check,
    CheckCircle2,
    Cpu,
    Database,
    Globe,
    Loader2,
    Rocket,
    Server,
    Tag,
    Upload,
} from 'lucide-react';
import { Button, Checkbox, Input, Label, Modal, Select, Textarea } from './ui';
import {
    createStorageVolume,
    getStorageVolume,
    listStorageNodes,
    listStorageVolumes,
} from './StorageManagement/storageManagementBackend';
import { errorMessage } from './StorageManagement/storagePresentation';
import { createModelCacheEntry } from './ModelCache/modelCacheBackend';
import { getGpuDriverStatus, installGpuDriver, waitForGpuDriverReady } from './ClusterMonitoringStack/gpuDriverBackend';

const STEPS = [
    { id: 'basics', label: 'Basic Info', icon: Server },
    { id: 'proxy', label: 'Network Proxy', icon: Globe },
    { id: 'versions', label: 'llm-d versions', icon: Tag },
    { id: 'accelerator', label: 'Accelerator', icon: Cpu },
    { id: 'modelCache', label: 'Model Cache', icon: Database },
    { id: 'confirm', label: 'Confirm', icon: Rocket },
];

const ACCESS_MODE_LABEL = { dra: 'DRA (Dynamic Resource Allocation)', plugin: 'Device plugin' };

const ACCELERATOR_VENDORS = [
    { id: 'intel', label: 'Intel GPU', disabled: false },
    { id: 'nvidia', label: 'Nvidia GPU', disabled: true },
];

const CAPACITY_PATTERN = /^\d+(Gi|Mi|Ti)$/;
const REPO_ID_PATTERN = /^[\w.-]+\/[\w.-]+$/;

function shortId() {
    return Math.random().toString(16).slice(2, 10);
}

async function request(path, options = {}) {
    const response = await fetch(path, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || payload.detail || `Request failed (${response.status})`);
    return payload;
}

// Polls a just-created Storage volume until it leaves the "pending"
// provisioning state (or a timeout elapses), since Model Cache downloads
// require a READY volume (see model_cache/service.py::get_ready_volume).
async function waitForVolumeReady(volumeId, { timeoutMs = 120000, intervalMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const volume = await getStorageVolume(volumeId);
        if (volume.status === 'ready') return volume;
        if (volume.status === 'failed') {
            throw new Error(volume.failureDetail || 'Storage volume provisioning failed');
        }
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for the storage volume to become ready');
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}

// Polls the llm-d versions step's real llm-d / llm-d-benchmark downloads
// (see llm_d_bench.cluster.repo_downloads on the backend) until both refs
// that were requested reach a terminal state (ready/failed), reporting
// intermediate progress via `onUpdate` so the UI can show live status.
async function waitForSoftwareDownloads(clusterId, { onUpdate, timeoutMs = 300000, intervalMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const status = await request(`/api/cluster/clusters/${encodeURIComponent(clusterId)}/software-downloads`);
        onUpdate?.(status);
        const pending = ['llmD', 'llmDBenchmark'].some((key) => status[key]?.state === 'downloading');
        if (!pending) return status;
        if (Date.now() > deadline) {
            throw new Error('Timed out waiting for llm-d / llm-d-benchmark downloads to finish');
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}

export function CreateClusterWizard({ onClose, onCreated }) {
    const [stepIndex, setStepIndex] = useState(0);
    const [cluster, setCluster] = useState(null); // created after Step 1
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);

    // Step 1: basic info
    const [name, setName] = useState('');
    const [description, setDescription] = useState('');
    const [file, setFile] = useState(null);

    // Step 2: proxy
    const [proxyMode, setProxyMode] = useState('auto');
    const [httpProxy, setHttpProxy] = useState('');
    const [httpsProxy, setHttpsProxy] = useState('');
    const [noProxy, setNoProxy] = useState('');

    // Step 4: versions
    const [llmDRef, setLlmDRef] = useState('');
    const [llmDBenchmarkRef, setLlmDBenchmarkRef] = useState('');
    // Real download progress for the refs above (see repo_downloads on the
    // backend) -- populated while goNext() from this step is in flight.
    const [versionsDownloading, setVersionsDownloading] = useState(false);
    const [versionsDownloadStatus, setVersionsDownloadStatus] = useState(null); // { llmD, llmDBenchmark }

    // Step 4: accelerator (optional). Installs the Intel GPU DRA driver or
    // device plugin itself -- detection scans every namespace, so there is
    // no namespace for the user to pick.
    const [acceleratorVendor, setAcceleratorVendor] = useState('intel');
    const [acceleratorEnabled, setAcceleratorEnabled] = useState(false);
    const [acceleratorAccessMode, setAcceleratorAccessMode] = useState('dra');
    const [acceleratorStatus, setAcceleratorStatus] = useState(null);
    const [acceleratorStatusLoading, setAcceleratorStatusLoading] = useState(false);
    const [acceleratorStatusError, setAcceleratorStatusError] = useState(null);

    // Step 5: model cache (optional)
    const [modelCacheEnabled, setModelCacheEnabled] = useState(false);
    const [prewarmEnabled, setPrewarmEnabled] = useState(false);
    const [secretNamespace, setSecretNamespace] = useState('llm-d-bench-storage');
    const [secretNamespaceTouched, setSecretNamespaceTouched] = useState(false);
    const [secretName, setSecretName] = useState(() => `hf-token-${shortId()}`);
    const [hfToken, setHfToken] = useState('');
    const [repoId, setRepoId] = useState('');
    const [revision, setRevision] = useState('main');
    const [storageMode, setStorageMode] = useState('new'); // 'new' | 'existing'
    const [existingVolumes, setExistingVolumes] = useState([]);
    const [existingVolumeId, setExistingVolumeId] = useState('');
    const [storageKind, setStorageKind] = useState('local-disk');
    const [storageName, setStorageName] = useState('');
    const [storageCapacity, setStorageCapacity] = useState('');
    const [hostPath, setHostPath] = useState('');
    const [nfsServer, setNfsServer] = useState('');
    const [nfsPath, setNfsPath] = useState('');
    const [storageNodes, setStorageNodes] = useState([]);

    // Step 5: finishing progress
    const [finishing, setFinishing] = useState(false);
    const [finishStatus, setFinishStatus] = useState([]); // [{label, state: 'pending'|'running'|'done'|'failed', detail}]
    const [finished, setFinished] = useState(false);

    const firstFieldRef = useRef(null);
    useEffect(() => {
        firstFieldRef.current?.focus();
    }, [stepIndex]);

    // Default HF_TOKEN secret namespace is per-cluster to avoid collisions
    // across clusters sharing the same underlying k8s API server; keeps in
    // sync with the cluster id unless the user has typed their own value.
    useEffect(() => {
        if (secretNamespaceTouched || !cluster?.id) return;
        setSecretNamespace(`llm-d-bench-storage-${cluster.id}`);
    }, [cluster?.id, secretNamespaceTouched]);

    useEffect(() => {
        if (stepIndex !== 4 || !modelCacheEnabled || storageMode !== 'existing' || !cluster) return undefined;
        const controller = new AbortController();
        (async () => {
            try {
                const items = await listStorageVolumes({ clusterId: cluster.id, status: 'ready', signal: controller.signal });
                setExistingVolumes(items);
                if (!existingVolumeId && items.length) setExistingVolumeId(items[0].id);
            } catch {
                // Non-fatal: user can still switch to "new volume".
            }
        })();
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [stepIndex, modelCacheEnabled, storageMode, cluster]);

    useEffect(() => {
        if (stepIndex !== 4 || !modelCacheEnabled || storageMode !== 'new' || !cluster || storageKind !== 'local-disk') return undefined;
        const controller = new AbortController();
        (async () => {
            try {
                const items = await listStorageNodes({ clusterId: cluster.id, signal: controller.signal });
                setStorageNodes(items.filter((node) => node.schedulable !== false));
            } catch {
                // Non-fatal: fields fall back to free text entry.
            }
        })();
        return () => controller.abort();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [stepIndex, modelCacheEnabled, storageMode, storageKind, cluster]);

    // Step 4: probe whether the selected access mode's driver/plugin is
    // already installed and ready on the target cluster (so we can offer
    // "reuse" instead of forcing an install). Re-checks whenever the access
    // mode changes.
    useEffect(() => {
        if (stepIndex !== 3 || !acceleratorEnabled || !cluster) return undefined;
        const controller = new AbortController();
        setAcceleratorStatusLoading(true);
        setAcceleratorStatusError(null);
        const timer = window.setTimeout(() => {
            (async () => {
                try {
                    const snapshot = await getGpuDriverStatus(acceleratorAccessMode, {
                        clusterId: cluster.id,
                        signal: controller.signal,
                    });
                    setAcceleratorStatus(snapshot);
                } catch (statusError) {
                    if (statusError.name !== 'AbortError') setAcceleratorStatusError(statusError);
                } finally {
                    if (!controller.signal.aborted) setAcceleratorStatusLoading(false);
                }
            })();
        }, 400);
        return () => {
            window.clearTimeout(timer);
            controller.abort();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [stepIndex, acceleratorEnabled, acceleratorAccessMode, cluster]);

    const basicsValid = name.trim().length > 0 && !!file;
    const proxyValid = proxyMode === 'auto' || Boolean(httpProxy.trim() || httpsProxy.trim() || noProxy.trim());
    const modelCacheStorageSpecValid = useMemo(() => {
        if (storageMode === 'existing') return Boolean(existingVolumeId);
        if (storageKind === 'local-disk') return hostPath.trim().startsWith('/');
        if (storageKind === 'nfs') return Boolean(nfsServer.trim() && nfsPath.trim().startsWith('/'));
        return false;
    }, [storageMode, existingVolumeId, storageKind, hostPath, nfsServer, nfsPath]);
    const modelCacheValid =
        !modelCacheEnabled ||
        (modelCacheStorageSpecValid &&
            (storageMode === 'existing' || CAPACITY_PATTERN.test(storageCapacity.trim())) &&
            // The HF_TOKEN secret is independent of prewarming: it's always
            // required once Model Cache is enabled, since other modules
            // (Evaluate/Monitoring) can reuse it later even without a
            // model downloaded here yet.
            secretNamespace.trim() &&
            secretName.trim() &&
            hfToken.trim() &&
            (!prewarmEnabled ||
                (REPO_ID_PATTERN.test(repoId.trim()) &&
                    revision.trim())));

    const goNext = async () => {
        setError('');
        if (stepIndex === 0) {
            if (!basicsValid || busy) return;
            setBusy(true);
            try {
                const body = new FormData();
                body.append('name', name.trim());
                body.append('description', description.trim());
                body.append('file', file);
                // Created as a draft: hidden from the main cluster list and
                // excluded from the "has deployments/storage" delete guards
                // until Finish flips it to a real cluster below. If the
                // wizard is cancelled first, onClose deletes this draft.
                body.append('draft', 'true');
                const response = await fetch('/api/cluster/clusters', { method: 'POST', body });
                const payload = await response.json().catch(() => ({}));
                if (!response.ok) throw new Error(payload.error || payload.detail || `Request failed (${response.status})`);
                setCluster(payload.cluster);
                setStepIndex(1);
            } catch (nextError) {
                setError(nextError.message);
            } finally {
                setBusy(false);
            }
            return;
        }
        if (stepIndex === 1) {
            if (!proxyValid || busy) return;
            setBusy(true);
            try {
                const payload = await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({
                        proxy:
                            proxyMode === 'custom'
                                ? { mode: 'custom', httpProxy: httpProxy.trim() || null, httpsProxy: httpsProxy.trim() || null, noProxy: noProxy.trim() || null }
                                : { mode: 'auto' },
                    }),
                });
                setCluster(payload.cluster);
                setStepIndex(2);
            } catch (nextError) {
                setError(nextError.message);
            } finally {
                setBusy(false);
            }
            return;
        }
        if (stepIndex === 2) {
            if (busy) return;
            setBusy(true);
            try {
                const trimmedLlmDRef = llmDRef.trim();
                const trimmedBenchmarkRef = llmDBenchmarkRef.trim();
                const payload = await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ llmDRef: trimmedLlmDRef || null, llmDBenchmarkRef: trimmedBenchmarkRef || null }),
                });
                let nextCluster = payload.cluster;
                setCluster(nextCluster);
                if (trimmedLlmDRef || trimmedBenchmarkRef) {
                    setVersionsDownloading(true);
                    setVersionsDownloadStatus(null);
                    await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}/software-downloads`, {
                        method: 'POST',
                        body: JSON.stringify({ llmDRef: trimmedLlmDRef || null, llmDBenchmarkRef: trimmedBenchmarkRef || null }),
                    });
                    const finalStatus = await waitForSoftwareDownloads(cluster.id, { onUpdate: setVersionsDownloadStatus });
                    const failed = ['llmD', 'llmDBenchmark'].filter((key) => finalStatus[key]?.state === 'failed');
                    if (failed.length) {
                        throw new Error(
                            failed
                                .map((key) => `${key === 'llmD' ? 'llm-d' : 'llm-d-benchmark'} download failed: ${finalStatus[key].error}`)
                                .join('; ')
                        );
                    }
                    nextCluster = {
                        ...nextCluster,
                        llmDRepoPath: finalStatus.llmD?.path ?? nextCluster.llmDRepoPath,
                        llmDBenchmarkRepoPath: finalStatus.llmDBenchmark?.path ?? nextCluster.llmDBenchmarkRepoPath,
                    };
                    setCluster(nextCluster);
                }
                setStepIndex(3);
            } catch (nextError) {
                setError(nextError.message);
            } finally {
                setVersionsDownloading(false);
                setBusy(false);
            }
            return;
        }
        if (stepIndex === 3) {
            setStepIndex(4);
            return;
        }
        if (stepIndex === 4) {
            if (!modelCacheValid) return;
            setStepIndex(5);
            return;
        }
    };

    const goBack = () => {
        setError('');
        if (stepIndex > 0) setStepIndex(stepIndex - 1);
    };

    const acceleratorNeedsInstall = acceleratorEnabled && !acceleratorStatus?.ready;

    // Flips the draft cluster created in Step 1 into a real, listed cluster.
    // Only called once every remaining wizard step has succeeded.
    const finalizeDraftCluster = async () => {
        const payload = await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ draft: false }),
        });
        setCluster(payload.cluster);
        return payload.cluster;
    };

    const runFinish = async () => {
        if (finishing || finished) return;
        setFinishing(true);
        setError('');
        if (!modelCacheEnabled && !acceleratorNeedsInstall) {
            const finalCluster = await finalizeDraftCluster();
            setFinishStatus([]);
            setFinished(true);
            setFinishing(false);
            onCreated?.(finalCluster);
            return;
        }
        const steps = [
            ...(acceleratorNeedsInstall ? [{ key: 'accelerator', label: 'Install accelerator component', state: 'pending' }] : []),
            ...(modelCacheEnabled
                ? [
                    { key: 'secret', label: 'Create HF_TOKEN secret', state: 'pending' },
                    ...(storageMode === 'new' ? [{ key: 'storage', label: 'Create storage volume', state: 'pending' }] : []),
                    ...(prewarmEnabled ? [{ key: 'model-cache', label: 'Start model cache download', state: 'pending' }] : []),
                ]
                : []),
        ];
        setFinishStatus(steps);
        const setStepState = (key, state, detail) =>
            setFinishStatus((current) => current.map((item) => (item.key === key ? { ...item, state, detail } : item)));
        try {
            if (acceleratorNeedsInstall) {
                setStepState('accelerator', 'running');
                await installGpuDriver(acceleratorAccessMode, { clusterId: cluster.id });
                await waitForGpuDriverReady(acceleratorAccessMode, { clusterId: cluster.id });
                setStepState('accelerator', 'done');
            }

            if (!modelCacheEnabled) {
                const finalCluster = await finalizeDraftCluster();
                setFinished(true);
                setFinishing(false);
                onCreated?.(finalCluster);
                return;
            }

            // The HF_TOKEN secret is always created once Model Cache is
            // enabled -- independent of whether a model is prewarmed now.
            setStepState('secret', 'running');
            const secretRef = await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}/hf-token-secrets`, {
                method: 'POST',
                body: JSON.stringify({ namespace: secretNamespace.trim(), name: secretName.trim(), token: hfToken.trim() }),
            });
            setStepState('secret', 'done');

            let volumeId = existingVolumeId;
            if (storageMode === 'new') {
                setStepState('storage', 'running');
                const volumePayload = {
                    clusterId: cluster.id,
                    name: storageName.trim(),
                    kind: storageKind,
                    capacity: storageCapacity.trim(),
                    readOnly: false,
                    purposes: ['model-cache'],
                    ...(storageKind === 'local-disk' ? { localDisk: { hostPath: hostPath.trim() } } : {}),
                    ...(storageKind === 'nfs' ? { nfs: { server: nfsServer.trim(), path: nfsPath.trim() } } : {}),
                };
                const created = await createStorageVolume(volumePayload);
                volumeId = created.id;
                const ready = await waitForVolumeReady(volumeId);
                volumeId = ready.id;
                setStepState('storage', 'done');
            }

            if (prewarmEnabled) {
                setStepState('model-cache', 'running');
                await createModelCacheEntry({
                    clusterId: cluster.id,
                    storageVolumeId: volumeId,
                    source: { kind: 'huggingface', huggingface: { repoId: repoId.trim(), revision: revision.trim() } },
                    tokenSource: { mode: 'existing-secret', namespace: secretRef.namespace, name: secretRef.name },
                });
                setStepState('model-cache', 'done');
            }
            setFinished(true);
            onCreated?.(await finalizeDraftCluster());
        } catch (nextError) {
            const failingKey = finishStatus.find((item) => item.state === 'running')?.key;
            if (failingKey) setStepState(failingKey, 'failed', errorMessage(nextError));
            setError(errorMessage(nextError, 'Failed to finish cluster setup'));
        } finally {
            setFinishing(false);
        }
    };

    const canGoNext =
        (stepIndex === 0 && basicsValid) ||
        (stepIndex === 1 && proxyValid) ||
        stepIndex === 2 ||
        stepIndex === 3 ||
        (stepIndex === 4 && modelCacheValid);

    // Best-effort cleanup: the cluster created at Step 1 is a draft (hidden
    // from the cluster list) until Finish flips it to real. If the wizard
    // is cancelled/closed before that, delete the leftover draft instead of
    // letting it linger.
    const handleClose = () => {
        if (cluster && !finished) {
            request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}`, { method: 'DELETE' }).catch(() => {});
        }
        onClose?.();
    };

    return (
        <Modal
            isOpen
            onClose={finishing ? undefined : handleClose}
            title="Add an existing k8s cluster"
            subtitle={`Step ${stepIndex + 1} of ${STEPS.length} · ${STEPS[stepIndex].label}`}
            size="xl"
            closeOnBackdrop={!finishing}
            closeOnEscape={!finishing}
            footer={
                <>
                    <Button variant="outline" onClick={handleClose} disabled={finishing}>Cancel</Button>
                    {stepIndex > 0 && stepIndex < 5 && (
                        <Button variant="outline" onClick={goBack} disabled={busy}>Back</Button>
                    )}
                    {stepIndex === 5 && !finished && (
                        <Button variant="outline" onClick={() => setStepIndex(4)} disabled={finishing}>Back</Button>
                    )}
                    {stepIndex < 5 && (
                        <Button variant="sky" onClick={goNext} isLoading={busy} disabled={!canGoNext}>
                            {stepIndex === 4 ? 'Review' : 'Next'} <ArrowRight className="h-3.5 w-3.5" />
                        </Button>
                    )}
                    {stepIndex === 5 && !finished && (
                        <Button variant="sky" onClick={runFinish} isLoading={finishing}>
                            <Rocket className="h-3.5 w-3.5" /> Finish
                        </Button>
                    )}
                    {stepIndex === 5 && finished && (
                        <Button variant="sky" onClick={onClose}>
                            <Check className="h-3.5 w-3.5" /> Done
                        </Button>
                    )}
                </>
            }
        >
            <div className="mx-auto max-w-4xl space-y-6">
                <ol className="grid gap-2" style={{ gridTemplateColumns: `repeat(${STEPS.length}, minmax(0, 1fr))` }} aria-label="Cluster creation progress">
                    {STEPS.map((step, index) => (
                        <li key={step.id} className="min-w-0">
                            <div className={`h-1.5 rounded-full transition-colors ${index <= stepIndex ? 'bg-sky-400' : 'bg-slate-800'}`} />
                            <div className={`mt-2 truncate text-[10px] font-bold uppercase tracking-wider ${index === stepIndex ? 'text-sky-300' : 'text-slate-500'}`}>
                                {index + 1}. {step.label}
                            </div>
                        </li>
                    ))}
                </ol>

                {error && (
                    <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
                    </div>
                )}

            {stepIndex === 0 && (
                <section aria-labelledby="wizard-basics-heading">
                    <h2 id="wizard-basics-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Server className="h-5 w-5 text-sky-400" /> Basic Info
                    </h2>
                <div className="space-y-4">
                    <div>
                        <Label htmlFor="wizard-cluster-name">Cluster name</Label>
                        <Input id="wizard-cluster-name" ref={firstFieldRef} value={name} onChange={(event) => setName(event.target.value)} autoFocus placeholder="my-cluster" />
                    </div>
                    <div>
                        <Label htmlFor="wizard-cluster-description">Description</Label>
                        <Textarea id="wizard-cluster-description" value={description} onChange={(event) => setDescription(event.target.value)} rows={3} placeholder="Optional description" />
                    </div>
                    <div>
                        <Label>Kubeconfig file</Label>
                        <div className="flex items-center gap-2 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
                            <Upload size={15} className="shrink-0 text-slate-400 dark:text-slate-500" />
                            <span className="flex-1 truncate text-sm text-theme-muted">{file ? file.name : 'Choose a kubeconfig file'}</span>
                            <input type="file" onChange={(event) => setFile(event.target.files?.[0] || null)} className="hidden" id="wizard-kubeconfig-file" />
                            <label htmlFor="wizard-kubeconfig-file" className="cursor-pointer rounded-md border border-emerald-500/40 px-2 py-1 text-xs font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/10">Browse</label>
                        </div>
                    </div>
                </div>
                </section>
            )}

            {stepIndex === 1 && (
                <section aria-labelledby="wizard-proxy-heading">
                    <h2 id="wizard-proxy-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Globe className="h-5 w-5 text-sky-400" /> Network Proxy
                    </h2>
                <div className="space-y-4">
                    <div className="space-y-2">
                        <label className="flex items-start gap-2 rounded-lg border border-slate-700/70 bg-slate-800/40 px-3 py-2.5">
                            <input type="radio" className="mt-1" name="proxy-mode" checked={proxyMode === 'auto'} onChange={() => setProxyMode('auto')} />
                            <span>
                                <span className="block text-sm font-medium text-theme-text">Auto-detect this cluster's proxy (recommended)</span>
                                <span className="block text-xs text-theme-muted mt-0.5">
                                    Automatic detection from the target cluster is not implemented yet; until then this
                                    falls back to the Prism backend's own proxy environment variables (pre-wizard
                                    behavior). Use "Custom" below if this cluster needs a different proxy.
                                </span>
                            </span>
                        </label>
                        <label className="flex items-start gap-2 rounded-lg border border-slate-700/70 bg-slate-800/40 px-3 py-2.5">
                            <input type="radio" className="mt-1" name="proxy-mode" checked={proxyMode === 'custom'} onChange={() => setProxyMode('custom')} />
                            <span className="block text-sm font-medium text-theme-text">Custom proxy for this cluster</span>
                        </label>
                    </div>
                    {proxyMode === 'custom' && (
                        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                            <div>
                                <Label htmlFor="wizard-http-proxy">HTTP_PROXY</Label>
                                <Input id="wizard-http-proxy" value={httpProxy} onChange={(event) => setHttpProxy(event.target.value)} placeholder="http://proxy:3128" />
                            </div>
                            <div>
                                <Label htmlFor="wizard-https-proxy">HTTPS_PROXY</Label>
                                <Input id="wizard-https-proxy" value={httpsProxy} onChange={(event) => setHttpsProxy(event.target.value)} placeholder="http://proxy:3128" />
                            </div>
                            <div>
                                <Label htmlFor="wizard-no-proxy">NO_PROXY</Label>
                                <Input id="wizard-no-proxy" value={noProxy} onChange={(event) => setNoProxy(event.target.value)} placeholder="localhost,.svc" />
                            </div>
                        </div>
                    )}
                </div>
                </section>
            )}

            {stepIndex === 2 && (
                <section aria-labelledby="wizard-versions-heading">
                    <h2 id="wizard-versions-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Tag className="h-5 w-5 text-sky-400" /> llm-d versions
                    </h2>
                <div className="space-y-4">
                    <div>
                        <Label htmlFor="wizard-llmd-ref">llm-d version (tag or commit SHA)</Label>
                        <Input id="wizard-llmd-ref" value={llmDRef} onChange={(event) => setLlmDRef(event.target.value)} placeholder="main, v0.2.0, or a commit SHA" disabled={versionsDownloading} />
                        {cluster?.llmDRepoPath && cluster.llmDRef === llmDRef.trim() && (
                            <p className="mt-1 text-[11px] text-emerald-400">Downloaded to {cluster.llmDRepoPath}</p>
                        )}
                    </div>
                    <div>
                        <Label htmlFor="wizard-llmd-benchmark-ref">llm-d-benchmark version (tag or commit SHA)</Label>
                        <Input id="wizard-llmd-benchmark-ref" value={llmDBenchmarkRef} onChange={(event) => setLlmDBenchmarkRef(event.target.value)} placeholder="main, v0.2.0, or a commit SHA" disabled={versionsDownloading} />
                        {cluster?.llmDBenchmarkRepoPath && cluster.llmDBenchmarkRef === llmDBenchmarkRef.trim() && (
                            <p className="mt-1 text-[11px] text-emerald-400">Downloaded to {cluster.llmDBenchmarkRepoPath}</p>
                        )}
                    </div>
                    <p className="text-xs text-theme-muted">
                        Both are optional; leave blank to skip downloading that module. Clicking Next actually clones the
                        selected ref into ~/.cache/llm-d-bench/repos on the backend host -- evaluation, monitoring, and
                        other modules reuse that cached checkout automatically afterwards.
                    </p>
                    {versionsDownloading && (
                        <div className="space-y-1.5 rounded-lg border border-slate-700/70 bg-slate-800/40 px-4 py-3 text-xs">
                            {llmDRef.trim() && (
                                <p className="flex items-center gap-2 text-theme-muted">
                                    {versionsDownloadStatus?.llmD?.state === 'ready' ? (
                                        <Check size={13} className="text-emerald-400" />
                                    ) : (
                                        <Loader2 size={13} className="animate-spin" />
                                    )}
                                    llm-d @ {llmDRef.trim()}: {versionsDownloadStatus?.llmD?.state || 'starting'}...
                                </p>
                            )}
                            {llmDBenchmarkRef.trim() && (
                                <p className="flex items-center gap-2 text-theme-muted">
                                    {versionsDownloadStatus?.llmDBenchmark?.state === 'ready' ? (
                                        <Check size={13} className="text-emerald-400" />
                                    ) : (
                                        <Loader2 size={13} className="animate-spin" />
                                    )}
                                    llm-d-benchmark @ {llmDBenchmarkRef.trim()}: {versionsDownloadStatus?.llmDBenchmark?.state || 'starting'}...
                                </p>
                            )}
                        </div>
                    )}
                </div>
                </section>
            )}

            {stepIndex === 3 && (
                <section aria-labelledby="wizard-accelerator-heading">
                    <h2 id="wizard-accelerator-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Cpu className="h-5 w-5 text-sky-400" /> Accelerator
                    </h2>
                <div className="space-y-4">
                    <nav className="flex overflow-x-auto border-b border-slate-700/70" role="tablist" aria-label="Accelerator vendor">
                        {ACCELERATOR_VENDORS.map((vendor) => (
                            <button
                                key={vendor.id}
                                type="button"
                                role="tab"
                                aria-selected={acceleratorVendor === vendor.id}
                                disabled={vendor.disabled}
                                title={vendor.disabled ? 'Not supported yet' : undefined}
                                onClick={() => !vendor.disabled && setAcceleratorVendor(vendor.id)}
                                className={`relative flex shrink-0 items-center gap-1.5 px-4 py-2.5 text-sm font-semibold transition-colors ${
                                    vendor.disabled
                                        ? 'cursor-not-allowed text-slate-600'
                                        : acceleratorVendor === vendor.id
                                            ? 'text-sky-300'
                                            : 'text-slate-400 hover:text-slate-200'
                                }`}
                            >
                                {vendor.label}
                                {vendor.disabled && (
                                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-slate-500">
                                        Coming soon
                                    </span>
                                )}
                                {!vendor.disabled && acceleratorVendor === vendor.id && (
                                    <span className="absolute inset-x-1 bottom-0 h-0.5 rounded-full bg-sky-400" />
                                )}
                            </button>
                        ))}
                    </nav>
                    <Checkbox
                        id="wizard-accelerator-enabled"
                        checked={acceleratorEnabled}
                        onChange={(event) => setAcceleratorEnabled(event.target.checked)}
                        label="Install the Intel GPU DRA driver or device plugin on this cluster"
                    />
                    {acceleratorEnabled && (
                        <div className="space-y-4 rounded-lg border border-slate-700/70 bg-slate-800/40 px-4 py-4">
                            <div>
                                <Label>GPU access mode</Label>
                                <div className="mt-1.5 flex gap-3">
                                    {['dra', 'plugin'].map((mode) => (
                                        <label key={mode} className="flex items-center gap-1.5 text-sm">
                                            <input
                                                type="radio"
                                                name="accelerator-access-mode"
                                                checked={acceleratorAccessMode === mode}
                                                onChange={() => setAcceleratorAccessMode(mode)}
                                            />
                                            {ACCESS_MODE_LABEL[mode]}
                                        </label>
                                    ))}
                                </div>
                            </div>

                            <p className="text-[11px] text-theme-muted">
                                Detection scans every namespace, so if the driver or plugin is already present anywhere on
                                the cluster it will be reused as-is -- no reinstall, no namespace to pick. Otherwise it is
                                installed from Intel's official upstream manifests when you finish the wizard. Both
                                projects are beta-quality upstream; avoid this on production clusters.
                            </p>

                            {acceleratorStatusLoading && (
                                <p className="flex items-center gap-2 text-xs text-theme-muted">
                                    <Loader2 size={13} className="animate-spin" /> Checking whether it is already installed on the cluster...
                                </p>
                            )}
                            {acceleratorStatusError && (
                                <p className="text-xs text-rose-300">Could not check current status: {errorMessage(acceleratorStatusError)}. You can still proceed; installation will be attempted on Finish.</p>
                            )}
                            {!acceleratorStatusLoading && !acceleratorStatusError && acceleratorStatus && (
                                <>
                                    {!acceleratorStatus.cluster_reachable && (
                                        <p className="text-xs text-amber-400">
                                            Could not reach the cluster to check current status. Installation will still be attempted on Finish.
                                        </p>
                                    )}
                                    {acceleratorStatus.cluster_reachable && acceleratorStatus.ready && (
                                        <p className="flex items-center gap-2 text-xs text-emerald-400">
                                            <Check size={13} /> Already installed and ready. It will be reused as-is -- no reinstall needed.
                                        </p>
                                    )}
                                    {acceleratorStatus.cluster_reachable && acceleratorStatus.installed && !acceleratorStatus.ready && (
                                        <p className="text-[11px] text-amber-400">{acceleratorStatus.message}</p>
                                    )}
                                    {acceleratorStatus.cluster_reachable && !acceleratorStatus.installed && (
                                        <p className="text-[11px] text-theme-muted">
                                            Not currently installed -- it will be installed with this access mode when you finish the wizard.
                                        </p>
                                    )}
                                </>
                            )}
                        </div>
                    )}
                </div>
                </section>
            )}


            {stepIndex === 4 && (
                <section aria-labelledby="wizard-modelcache-heading">
                    <h2 id="wizard-modelcache-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Database className="h-5 w-5 text-sky-400" /> Model Cache
                    </h2>
                <div className="space-y-4">
                    <Checkbox
                        id="wizard-model-cache-enabled"
                        checked={modelCacheEnabled}
                        onChange={(event) => setModelCacheEnabled(event.target.checked)}
                        label="Create a storage volume for model-cache on this cluster"
                    />
                    {modelCacheEnabled && (
                        <div className="space-y-4 rounded-lg border border-slate-700/70 bg-slate-800/40 px-4 py-4">
                            <div>
                                <Label>Storage volume</Label>
                                <div className="mt-1.5 flex gap-2">
                                    <label className="flex items-center gap-1.5 text-sm">
                                        <input type="radio" name="storage-mode" checked={storageMode === 'existing'} onChange={() => setStorageMode('existing')} />
                                        Use an existing volume
                                    </label>
                                    <label className="flex items-center gap-1.5 text-sm">
                                        <input type="radio" name="storage-mode" checked={storageMode === 'new'} onChange={() => setStorageMode('new')} />
                                        Create a new volume
                                    </label>
                                </div>
                            </div>

                            {storageMode === 'existing' && (
                                <div>
                                    <Select value={existingVolumeId} onChange={(event) => setExistingVolumeId(event.target.value)}>
                                        <option value="">Select a ready storage volume</option>
                                        {existingVolumes.map((volume) => (
                                            <option key={volume.id} value={volume.id}>{volume.name || volume.id} ({volume.kind}, {volume.capacity})</option>
                                        ))}
                                    </Select>
                                    {!existingVolumes.length && (
                                        <p className="mt-1.5 text-[11px] text-amber-300">No ready storage volumes found on this cluster yet. Create a new one instead.</p>
                                    )}
                                </div>
                            )}

                            {storageMode === 'new' && (
                                <div className="space-y-3">
                                    <p className="text-[11px] leading-relaxed text-slate-400">
                                        Same fields as the Storage page's manual "New storage volume" form -- there are
                                        no default values, fill in everything below yourself.
                                    </p>
                                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                        <div>
                                            <Label htmlFor="wizard-storage-kind">Type</Label>
                                            <Select id="wizard-storage-kind" value={storageKind} onChange={(event) => setStorageKind(event.target.value)}>
                                                <option value="local-disk">hostPath</option>
                                                <option value="nfs">NFS</option>
                                            </Select>
                                        </div>
                                        <div>
                                            <Label htmlFor="wizard-storage-capacity">Capacity</Label>
                                            <Input id="wizard-storage-capacity" value={storageCapacity} onChange={(event) => setStorageCapacity(event.target.value.trim())} placeholder="100Gi" error={Boolean(storageCapacity) && !CAPACITY_PATTERN.test(storageCapacity.trim())} />
                                        </div>
                                    </div>
                                    <div>
                                        <Label htmlFor="wizard-storage-name">Name (optional)</Label>
                                        <Input id="wizard-storage-name" value={storageName} onChange={(event) => setStorageName(event.target.value)} placeholder="model-cache" />
                                    </div>
                                    {storageKind === 'local-disk' && (
                                        <div>
                                            <Label htmlFor="wizard-host-path">Host path</Label>
                                            <Input id="wizard-host-path" value={hostPath} onChange={(event) => setHostPath(event.target.value.trim())} placeholder="/data/model-cache" />
                                            {storageNodes.length > 0 && (
                                                <div className="mt-1.5 flex flex-wrap gap-1.5">
                                                    {storageNodes.map((node) => (
                                                        <span key={node.name} className="rounded-full border border-slate-700 px-2 py-0.5 text-[11px] text-slate-300">{node.name}</span>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                    {storageKind === 'nfs' && (
                                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                            <div>
                                                <Label htmlFor="wizard-nfs-server">Server</Label>
                                                <Input id="wizard-nfs-server" value={nfsServer} onChange={(event) => setNfsServer(event.target.value.trim())} placeholder="nfs.example.com" />
                                            </div>
                                            <div>
                                                <Label htmlFor="wizard-nfs-path">Export path</Label>
                                                <Input id="wizard-nfs-path" value={nfsPath} onChange={(event) => setNfsPath(event.target.value.trim())} placeholder="/export/models" />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}

                            <div className="border-t border-slate-700/60 pt-4">
                                <p className="mb-3 text-xs font-semibold uppercase tracking-wide text-slate-400">HF_TOKEN secret</p>
                                <p className="mb-3 text-[11px] leading-relaxed text-slate-400">
                                    Required whenever Model Cache is enabled, whether or not you prewarm a model now --
                                    Evaluate/Monitoring can reuse this secret later to pull gated models.
                                </p>
                                <div className="space-y-4">
                                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                        <div>
                                            <Label htmlFor="wizard-secret-namespace">HF_TOKEN secret namespace</Label>
                                            <Input id="wizard-secret-namespace" value={secretNamespace} onChange={(event) => { setSecretNamespaceTouched(true); setSecretNamespace(event.target.value); }} placeholder="llm-d-bench-storage-<cluster id>" />
                                        </div>
                                        <div>
                                            <Label htmlFor="wizard-secret-name">Secret name</Label>
                                            <Input id="wizard-secret-name" value={secretName} onChange={(event) => setSecretName(event.target.value)} />
                                        </div>
                                    </div>
                                    <div>
                                        <Label htmlFor="wizard-hf-token">HuggingFace token</Label>
                                        <Input id="wizard-hf-token" type="password" value={hfToken} onChange={(event) => setHfToken(event.target.value)} placeholder="hf_..." />
                                    </div>
                                </div>
                            </div>

                            <div className="border-t border-slate-700/60 pt-4">
                                <Checkbox
                                    id="wizard-prewarm-enabled"
                                    checked={prewarmEnabled}
                                    onChange={(event) => setPrewarmEnabled(event.target.checked)}
                                    label="Also pre-download (prewarm) a model into this cache now"
                                />
                                {prewarmEnabled && (
                                    <div className="mt-4 space-y-4">
                                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                                            <div>
                                                <Label htmlFor="wizard-repo-id">Model repo id</Label>
                                                <Input id="wizard-repo-id" value={repoId} onChange={(event) => setRepoId(event.target.value)} placeholder="meta-llama/Llama-3.1-8B-Instruct" error={Boolean(repoId) && !REPO_ID_PATTERN.test(repoId.trim())} />
                                            </div>
                                            <div>
                                                <Label htmlFor="wizard-revision">Revision</Label>
                                                <Input id="wizard-revision" value={revision} onChange={(event) => setRevision(event.target.value)} placeholder="main" />
                                            </div>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    )}
                </div>
                </section>
            )}

            {stepIndex === 5 && (
                <section aria-labelledby="wizard-confirm-heading">
                    <h2 id="wizard-confirm-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold text-slate-100">
                        <Rocket className="h-5 w-5 text-sky-400" /> Confirm
                    </h2>
                <div className="space-y-4">
                    <div className="rounded-lg border border-slate-700/70 bg-slate-800/40 px-4 py-3 text-sm">
                        <div className="font-semibold text-theme-text">{cluster?.name}</div>
                        <div className="mt-1 text-xs text-theme-muted">
                            Proxy: {proxyMode === 'custom' ? 'custom' : 'auto (falls back to backend env for now)'} &middot;
                            {' '}llm-d: {llmDRef.trim() || 'default'}{cluster?.llmDRepoPath ? ` (downloaded to ${cluster.llmDRepoPath})` : ''}
                            {' '}&middot; llm-d-benchmark: {llmDBenchmarkRef.trim() || 'default'}{cluster?.llmDBenchmarkRepoPath ? ` (downloaded to ${cluster.llmDBenchmarkRepoPath})` : ''}
                        </div>
                        <div className="mt-1 text-xs text-theme-muted">
                            Accelerator: {acceleratorEnabled
                                ? `${ACCESS_MODE_LABEL[acceleratorAccessMode]} (${acceleratorNeedsInstall ? 'install' : 'already ready, reuse'})`
                                : 'skipped'}
                        </div>
                        <div className="mt-1 text-xs text-theme-muted">
                            Model cache: {modelCacheEnabled
                                ? (prewarmEnabled ? `storage + HF_TOKEN secret + prewarm ${repoId.trim()}@${revision.trim()}` : 'storage volume + HF_TOKEN secret (no prewarm)')
                                : 'skipped'}
                        </div>
                    </div>
                    {finishStatus.length > 0 && (
                        <ul className="space-y-1.5">
                            {finishStatus.map((item) => (
                                <li key={item.key} className="flex items-center gap-2 text-sm">
                                    {item.state === 'running' && <Loader2 size={14} className="animate-spin text-sky-400" />}
                                    {item.state === 'done' && <Check size={14} className="text-emerald-400" />}
                                    {item.state === 'failed' && <span className="text-rose-400">&#10007;</span>}
                                    {item.state === 'pending' && <span className="h-2 w-2 rounded-full bg-slate-600" />}
                                    <span className={item.state === 'failed' ? 'text-rose-300' : 'text-theme-text'}>{item.label}</span>
                                    {item.detail && <span className="text-xs text-rose-300">— {item.detail}</span>}
                                </li>
                            ))}
                        </ul>
                    )}
                    {finished && (
                        <p className="flex items-center gap-2 text-sm text-emerald-400">
                            <CheckCircle2 className="h-4 w-4" /> Cluster setup complete.
                        </p>
                    )}
                </div>
                </section>
            )}
            </div>
        </Modal>
    );
}

export default CreateClusterWizard;
