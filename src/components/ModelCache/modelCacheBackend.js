// API client for the Model Cache module (GET/POST/DELETE /api/v1/model-cache/...).
// Mirrors the fetch/error-handling conventions used by storageManagementBackend.js.

function extractError(payload, response) {
    if (payload?.detail && typeof payload.detail === 'object') {
        return payload.detail.message || payload.detail.code || `Request failed (${response.status})`;
    }
    return payload?.error || payload?.detail || payload?.title || `Request failed (${response.status})`;
}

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

export async function listModelCacheEntries({ clusterId, storageVolumeId, signal } = {}) {
    const params = new URLSearchParams();
    if (clusterId) params.set('cluster_id', clusterId);
    if (storageVolumeId) params.set('storage_volume_id', storageVolumeId);
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await fetch(`/api/v1/model-cache/entries${suffix}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('Model cache entry list response is invalid');
    return payload.items;
}

export async function getModelCacheEntry(entryId, { signal } = {}) {
    const response = await fetch(`/api/v1/model-cache/entries/${encodeURIComponent(entryId)}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload;
}

export async function createModelCacheEntry(payload) {
    const response = await fetch('/api/v1/model-cache/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const body = await readJson(response);
    if (!response.ok) throw problemError(body, response);
    return body;
}

export async function retryModelCacheEntry(entryId) {
    const response = await fetch(`/api/v1/model-cache/entries/${encodeURIComponent(entryId)}/retry`, { method: 'POST' });
    const body = await readJson(response);
    if (!response.ok) throw problemError(body, response);
    return body;
}

export async function deleteModelCacheEntry(entryId) {
    const response = await fetch(`/api/v1/model-cache/entries/${encodeURIComponent(entryId)}`, { method: 'DELETE' });
    const body = await readJson(response);
    if (!response.ok) throw problemError(body, response);
    return body;
}

export async function getModelCacheEntryLogs(entryId, { node, signal } = {}) {
    const params = new URLSearchParams();
    if (node) params.set('node', node);
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await fetch(`/api/v1/model-cache/entries/${encodeURIComponent(entryId)}/logs${suffix}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload.logs || '';
}

export async function searchHuggingFaceModels(query, { limit = 20, signal } = {}) {
    const params = new URLSearchParams({ query: query || '', limit: String(limit) });
    const response = await fetch(`/api/v1/model-cache/huggingface/search?${params.toString()}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('HuggingFace search response is invalid');
    return payload.items;
}

export async function getHuggingFaceModelDetail(repoId, { signal } = {}) {
    const encodedRepoId = String(repoId || '').split('/').map(encodeURIComponent).join('/');
    const response = await fetch(`/api/v1/model-cache/huggingface/models/${encodedRepoId}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload;
}
