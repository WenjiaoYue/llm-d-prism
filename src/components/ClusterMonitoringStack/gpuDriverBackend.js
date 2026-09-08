// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Client for the Intel GPU DRA driver / device plugin installer API. This is
// a separate, decoupled API from acceleratorObservabilityBackend.js, which
// only installs the xpumd *telemetry* chart on top of an already-present
// driver -- this one installs the driver/plugin itself.

const BASE_PATH = '/api/v1/monitoring/gpu-driver';

function errorDetails(payload, response) {
    const detail = payload?.detail;
    if (typeof detail === 'string') {
        return { message: detail };
    }
    if (detail && typeof detail === 'object') {
        return detail;
    }
    return {
        message: payload?.message || payload?.error || `${response.status} ${response.statusText}`,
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
        const error = new Error(detail.message || 'GPU driver request failed');
        error.status = response.status;
        throw error;
    }
    return payload;
}

export function getGpuDriverStatus(accessMode, { clusterId, signal } = {}) {
    const query = new URLSearchParams({ access_mode: accessMode });
    if (clusterId) query.set('cluster_id', clusterId);
    return requestJson(`${BASE_PATH}/status?${query.toString()}`, { signal });
}

export function installGpuDriver(accessMode, { clusterId, signal } = {}) {
    const query = clusterId ? `?cluster_id=${encodeURIComponent(clusterId)}` : '';
    return requestJson(`${BASE_PATH}/install${query}`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_mode: accessMode }),
    });
}

// Polls status until the driver/plugin is ready, or the timeout elapses.
export async function waitForGpuDriverReady(accessMode, { clusterId, timeoutMs = 300000, intervalMs = 5000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const status = await getGpuDriverStatus(accessMode, { clusterId });
        if (status.ready) return status;
        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for the Intel GPU ${accessMode === 'dra' ? 'DRA driver' : 'device plugin'} to become ready`);
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
}
