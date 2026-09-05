// API client for the Storage module (GET/POST/DELETE /api/v1/storage/...).
// Mirrors the fetch/error-handling conventions used by remoteDeployBackend.js.

function extractError(payload, response) {
    if (payload?.detail && typeof payload.detail === 'object') {
        return payload.detail.message || payload.detail.code || `Request failed (${response.status})`;
    }
    return payload?.error || payload?.detail || payload?.title || `Request failed (${response.status})`;
}

// Builds an Error that keeps the RFC7807 problem details emitted by the
// storage API so callers can react to `code` instead of parsing prose.
function problemError(payload, response) {
    const error = new Error(extractError(payload, response));
    error.status = response.status;
    error.code = payload?.code || (typeof payload?.detail === 'object' ? payload.detail?.code : undefined) || '';
    error.title = payload?.title || '';
    error.details = payload?.detail ?? payload?.error ?? null;
    return error;
}

async function readJson(response) {
    if (response.status === 204) return {};
    return response.json().catch(() => ({}));
}

export async function listStorageVolumes({ clusterId, kind, status, purpose, query, signal } = {}) {
    const params = new URLSearchParams();
    if (clusterId) params.set('cluster_id', clusterId);
    if (kind) params.set('kind', kind);
    if (status) params.set('status', status);
    if (purpose) params.set('purpose', purpose);
    if (query) params.set('query', query);
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await fetch(`/api/v1/storage/volumes${suffix}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('Storage volume list response is invalid');
    return payload.items;
}

export async function getStorageVolume(volumeId, { signal } = {}) {
    const response = await fetch(`/api/v1/storage/volumes/${encodeURIComponent(volumeId)}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload;
}

export async function getStorageResourceStatuses(volumeIds, { signal } = {}) {
    const params = new URLSearchParams();
    for (const volumeId of volumeIds) params.append('volume_id', volumeId);
    if (!params.size) return {};
    const response = await fetch(`/api/v1/storage/volume-resource-status?${params.toString()}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!payload.items || typeof payload.items !== 'object' || Array.isArray(payload.items)) {
        throw new Error('Storage resource status response is invalid');
    }
    return payload.items;
}

export async function createStorageVolume(payload) {
    const response = await fetch('/api/v1/storage/volumes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const body = await readJson(response);
    if (!response.ok) throw problemError(body, response);
    return body;
}

export async function deleteStorageVolume(volumeId) {
    const response = await fetch(`/api/v1/storage/volumes/${encodeURIComponent(volumeId)}`, { method: 'DELETE' });
    if (response.status === 204) return;
    const payload = await readJson(response);
    throw problemError(payload, response);
}

// Rebaselines a `local-disk` volume's node-drift baseline to the cluster's
// current nodes, clearing the "new node detected" warning after an operator
// has manually confirmed/replicated the hostPath content onto it.
export async function acknowledgeStorageVolumeNodes(volumeId) {
    const response = await fetch(`/api/v1/storage/volumes/${encodeURIComponent(volumeId)}/acknowledge-nodes`, {
        method: 'POST',
    });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload;
}

export async function listStorageClasses({ clusterId, signal } = {}) {
    const params = new URLSearchParams({ cluster_id: clusterId || '' });
    const response = await fetch(`/api/v1/storage/storage-classes?${params.toString()}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('Storage class list response is invalid');
    return payload.items;
}

export async function listStorageNodes({ clusterId, signal } = {}) {
    const params = new URLSearchParams({ cluster_id: clusterId || '' });
    const response = await fetch(`/api/v1/storage/nodes?${params.toString()}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('Storage node list response is invalid');
    return payload.items;
}
