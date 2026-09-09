// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.

async function clusterRequest(path, options = {}) {
    const response = await fetch(path, options);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || payload.error || `Cluster request failed (${response.status})`);
    return payload;
}

export function loadClusters() {
    return clusterRequest('/api/cluster/clusters');
}

export async function loadCluster(clusterId) {
    const payload = await loadClusters();
    const cluster = (payload?.items || []).find((item) => item.id === clusterId);
    if (!cluster) throw new Error(`Cluster ${clusterId} was not found`);
    return cluster;
}

export function selectCluster(clusterId) {
    const query = new URLSearchParams({ clusterId });
    return clusterRequest(`/api/cluster/session?${query.toString()}`);
}

export function loadClusterOverview(clusterId) {
    const query = new URLSearchParams({ clusterId });
    return clusterRequest(`/api/cluster/overview?${query.toString()}`);
}

export function loadModelSecrets(clusterId) {
    const query = new URLSearchParams({ clusterId });
    return clusterRequest(`/api/cluster/model-secrets?${query.toString()}`);
}
