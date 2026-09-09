// "Edit cluster" modal for the Clusters overview page.
//
// Lets an operator update a cluster's name/description, network proxy, and
// pinned llm-d / llm-d-benchmark versions after creation (the wizard only
// captures these once, at creation time). Mirrors the same PATCH
// `/api/cluster/clusters/{id}` + `POST .../software-downloads` flow used by
// CreateClusterWizard's Proxy/Versions steps, so a ref change here actually
// triggers a real (re-)download instead of just updating the pinned ref.
import { useEffect, useState } from 'react';
import { Button, Input, Label, Modal, Textarea } from './ui';

async function request(path, options = {}) {
    const response = await fetch(path, {
        headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || payload.detail || `Request failed (${response.status})`);
    return payload;
}

// Polls the llm-d versions software-downloads endpoint until both refs that
// were requested reach a terminal state (ready/failed) -- see
// CreateClusterWizard.jsx's identically-named helper for the wizard's copy.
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

export function EditClusterModal({ cluster, onClose, onSaved }) {
    const [name, setName] = useState('');
    const [description, setDescription] = useState('');
    const [proxyMode, setProxyMode] = useState('auto');
    const [httpProxy, setHttpProxy] = useState('');
    const [httpsProxy, setHttpsProxy] = useState('');
    const [noProxy, setNoProxy] = useState('');
    const [llmDRef, setLlmDRef] = useState('');
    const [llmDBenchmarkRef, setLlmDBenchmarkRef] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [downloadStatus, setDownloadStatus] = useState(null);

    useEffect(() => {
        if (!cluster) return;
        setName(cluster.name || '');
        setDescription(cluster.description || '');
        setProxyMode(cluster.proxy?.mode === 'custom' ? 'custom' : 'auto');
        setHttpProxy(cluster.proxy?.httpProxy || '');
        setHttpsProxy(cluster.proxy?.httpsProxy || '');
        setNoProxy(cluster.proxy?.noProxy || '');
        setLlmDRef(cluster.llmDRef || '');
        setLlmDBenchmarkRef(cluster.llmDBenchmarkRef || '');
        setError('');
        setDownloadStatus(null);
    }, [cluster]);

    if (!cluster) return null;

    const trimmedName = name.trim();
    const proxyValid = proxyMode === 'auto' || Boolean(httpProxy.trim() || httpsProxy.trim() || noProxy.trim());
    const nameValid = Boolean(trimmedName);
    const canSave = nameValid && proxyValid && !busy;

    const submit = async () => {
        if (!canSave) return;
        setBusy(true);
        setError('');
        try {
            const trimmedLlmDRef = llmDRef.trim();
            const trimmedBenchmarkRef = llmDBenchmarkRef.trim();
            const refsChanged = trimmedLlmDRef !== (cluster.llmDRef || '') || trimmedBenchmarkRef !== (cluster.llmDBenchmarkRef || '');
            const payload = await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}`, {
                method: 'PATCH',
                body: JSON.stringify({
                    name: trimmedName,
                    description: description.trim(),
                    proxy:
                        proxyMode === 'custom'
                            ? { mode: 'custom', httpProxy: httpProxy.trim() || null, httpsProxy: httpsProxy.trim() || null, noProxy: noProxy.trim() || null }
                            : { mode: 'auto' },
                    llmDRef: trimmedLlmDRef || null,
                    llmDBenchmarkRef: trimmedBenchmarkRef || null,
                }),
            });
            let nextCluster = payload.cluster;
            if (refsChanged && (trimmedLlmDRef || trimmedBenchmarkRef)) {
                setDownloadStatus({ downloading: true });
                await request(`/api/cluster/clusters/${encodeURIComponent(cluster.id)}/software-downloads`, {
                    method: 'POST',
                    body: JSON.stringify({ llmDRef: trimmedLlmDRef || null, llmDBenchmarkRef: trimmedBenchmarkRef || null }),
                });
                const finalStatus = await waitForSoftwareDownloads(cluster.id, { onUpdate: setDownloadStatus });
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
            }
            onSaved?.(nextCluster);
        } catch (nextError) {
            setError(nextError.message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            isOpen={!!cluster}
            onClose={() => !busy && onClose?.()}
            title="Edit cluster"
            size="md"
            footer={<>
                <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
                <Button variant="sky" onClick={submit} isLoading={busy} disabled={!canSave}>Save changes</Button>
            </>}
        >
            <div className="space-y-5">
                <div className="space-y-2">
                    <Label htmlFor="edit-cluster-name">Name</Label>
                    <Input id="edit-cluster-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="Cluster name" disabled={busy} />
                </div>
                <div className="space-y-2">
                    <Label htmlFor="edit-cluster-description">Description</Label>
                    <Textarea id="edit-cluster-description" value={description} onChange={(event) => setDescription(event.target.value)} placeholder="Optional description" rows={2} disabled={busy} />
                </div>
                <div className="space-y-2">
                    <Label>Network proxy</Label>
                    <label className="flex items-start gap-2 text-sm text-slate-300">
                        <input type="radio" className="mt-1" name="edit-proxy-mode" checked={proxyMode === 'auto'} onChange={() => setProxyMode('auto')} disabled={busy} />
                        Auto (falls back to backend env)
                    </label>
                    <label className="flex items-start gap-2 text-sm text-slate-300">
                        <input type="radio" className="mt-1" name="edit-proxy-mode" checked={proxyMode === 'custom'} onChange={() => setProxyMode('custom')} disabled={busy} />
                        Custom
                    </label>
                    {proxyMode === 'custom' && (
                        <div className="grid gap-3 pl-6 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="edit-http-proxy">HTTP_PROXY</Label>
                                <Input id="edit-http-proxy" value={httpProxy} onChange={(event) => setHttpProxy(event.target.value)} placeholder="http://proxy:3128" disabled={busy} />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="edit-https-proxy">HTTPS_PROXY</Label>
                                <Input id="edit-https-proxy" value={httpsProxy} onChange={(event) => setHttpsProxy(event.target.value)} placeholder="http://proxy:3128" disabled={busy} />
                            </div>
                            <div className="space-y-1.5 sm:col-span-2">
                                <Label htmlFor="edit-no-proxy">NO_PROXY</Label>
                                <Input id="edit-no-proxy" value={noProxy} onChange={(event) => setNoProxy(event.target.value)} placeholder="localhost,.svc" disabled={busy} />
                            </div>
                        </div>
                    )}
                </div>
                <div className="space-y-2">
                    <Label htmlFor="edit-llmd-ref">llm-d version</Label>
                    <Input id="edit-llmd-ref" value={llmDRef} onChange={(event) => setLlmDRef(event.target.value)} placeholder="main, v0.2.0, or a commit SHA" disabled={busy} />
                    <Label htmlFor="edit-llmd-benchmark-ref">llm-d-benchmark version</Label>
                    <Input id="edit-llmd-benchmark-ref" value={llmDBenchmarkRef} onChange={(event) => setLlmDBenchmarkRef(event.target.value)} placeholder="main, v0.2.0, or a commit SHA" disabled={busy} />
                    <p className="text-xs text-slate-500">Changing a version re-downloads that repo to ~/.cache/llm-d-bench before saving.</p>
                    {downloadStatus?.llmD && (
                        <p className="text-xs text-cyan-300">llm-d: {downloadStatus.llmD.state}...</p>
                    )}
                    {downloadStatus?.llmDBenchmark && (
                        <p className="text-xs text-cyan-300">llm-d-benchmark: {downloadStatus.llmDBenchmark.state}...</p>
                    )}
                </div>
                {error && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-400">{error}</p>}
            </div>
        </Modal>
    );
}

export default EditClusterModal;
