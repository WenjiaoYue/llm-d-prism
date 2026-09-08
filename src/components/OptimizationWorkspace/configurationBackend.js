// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import { createResourceLoader } from '../../utils/resourceLoader';

async function postConfiguration(operation, body) {
    const response = await fetch(`/api/v1/configurations/${operation}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(payload.error || payload.detail || `Configuration ${operation} failed (${response.status})`);
    }
    return payload;
}

export function resolveConfigurations(request) {
    return postConfiguration('resolve', request);
}

export function renderConfiguration(candidateConfig, render = {}) {
    return postConfiguration('render', {
        candidate_config: candidateConfig,
        render: { ...render, format: 'manifest' },
    });
}

export function saveConfiguration(deployableConfiguration, name) {
    return postConfiguration('save', {
        deployable_configuration: deployableConfiguration,
        file: { name },
    });
}

export const loadConfigurationCapabilities = createResourceLoader(async () => {
    const response = await fetch('/api/v1/configurations/capabilities');
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || 'Unable to load deployment capabilities');
    return payload;
});

export async function loadConfigurationArtifacts() {
    const response = await fetch('/api/v1/configurations/artifacts');
    const payload = await response.json().catch(() => ([]));
    if (!response.ok) throw new Error(payload.detail || 'Unable to load saved deployment YAML files');
    return Array.isArray(payload) ? payload : [];
}

export async function deleteConfigurationArtifact(artifactId) {
    const response = await fetch(`/api/v1/configurations/artifacts/${encodeURIComponent(artifactId)}`, { method: 'DELETE' });
    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(payload.detail || 'Unable to delete saved deployment YAML');
    }
}
