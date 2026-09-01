// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

const BASE_PATH = '/api/v1/monitoring/accelerators';

function errorDetails(payload, response) {
    const detail = payload?.detail;
    if (typeof detail === 'string') {
        return { message: detail };
    }
    if (detail && typeof detail === 'object') {
        return detail;
    }
    return {
        code: payload?.code,
        message: payload?.message || payload?.error || `${response.status} ${response.statusText}`,
        retryable: payload?.retryable,
    };
}

async function requestJson(path, options = {}) {
    const headers = new Headers(options.headers);
    const token = localStorage.getItem('prism_github_access_token');
    if (token) headers.set('X-Prism-Github-Token', token);

    const response = await fetch(path, { ...options, headers });
    let payload = null;
    try {
        payload = await response.json();
    } catch {
        payload = null;
    }

    if (!response.ok) {
        const detail = errorDetails(payload, response);
        const error = new Error(detail.message || 'Accelerator observability request failed');
        error.code = detail.code || `HTTP_${response.status}`;
        error.retryable = Boolean(detail.retryable);
        error.status = response.status;
        throw error;
    }
    return payload;
}

export function getAcceleratorCapabilities({ signal } = {}) {
    return requestJson(BASE_PATH, { signal });
}

export function getAcceleratorStatus(accelerator, { namespace, accessMode, signal, clusterId } = {}) {
    const query = new URLSearchParams({ namespace });
    if (accessMode) query.set('access_mode', accessMode);
    if (clusterId) query.set('cluster_id', clusterId);
    return requestJson(`${BASE_PATH}/${encodeURIComponent(accelerator)}/status?${query.toString()}`, { signal });
}

export function preflightAcceleratorInstall(request, { signal, clusterId } = {}) {
    const accelerator = request?.accelerator || 'intel_gpu';
    const query = clusterId ? `?cluster_id=${encodeURIComponent(clusterId)}` : '';
    return requestJson(`${BASE_PATH}/${encodeURIComponent(accelerator)}/installations/preflight${query}`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
    });
}

export function installAccelerator(request, idempotencyKey, clusterId) {
    const accelerator = request?.accelerator || 'intel_gpu';
    const query = clusterId ? `?cluster_id=${encodeURIComponent(clusterId)}` : '';
    return requestJson(`${BASE_PATH}/${encodeURIComponent(accelerator)}/installations${query}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(request),
    });
}

export function getAcceleratorOperation(accelerator, operationId, { signal } = {}) {
    return requestJson(
        `${BASE_PATH}/${encodeURIComponent(accelerator)}/operations/${encodeURIComponent(operationId)}`,
        { signal }
    );
}

export function getAcceleratorLinks(accelerator, { signal, clusterId } = {}) {
    const query = clusterId ? `?cluster_id=${encodeURIComponent(clusterId)}` : '';
    return requestJson(`${BASE_PATH}/${encodeURIComponent(accelerator)}/links${query}`, { signal });
}
