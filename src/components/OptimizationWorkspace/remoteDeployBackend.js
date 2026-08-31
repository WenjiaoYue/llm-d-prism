// Remote deployment API client. Passwords are accepted only as per-request
// credentials and are never returned by the server or persisted by the workflow.

async function post(path, body) {
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    return payload;
}

function extractError(payload, response) {
    if (payload?.detail && typeof payload.detail === 'object') {
        return payload.detail.message || payload.detail.code || `Request failed (${response.status})`;
    }
    return payload?.error || payload?.detail || `Request failed (${response.status})`;
}

async function rebindLocalDeploymentRun(runId) {
    const clusterSessionId = sessionStorage.getItem('prism_cluster_session_id');
    if (!clusterSessionId) return;
    await post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cluster-session`, {
        cluster_session_id: clusterSessionId,
    });
}

export async function getRemoteDeploymentDefaults() {
    const response = await fetch('/api/remote-deploy/defaults');
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || payload.error || `Request failed (${response.status})`);
    return payload;
}

export async function startLocalDeployment(configurations, provenance) {
    return post('/api/v1/deployments/runs', {
        configurations,
        provenance,
    });
}

export async function startLocalEvaluation(deploymentExecutionId, options = {}) {
    return post('/api/v1/evaluate/runs', {
        deployment_execution_id: deploymentExecutionId,
        cluster_session_id: sessionStorage.getItem('prism_cluster_session_id') || undefined,
        ...options,
    });
}

export async function getLocalEvaluationRun(runId) {
    const response = await fetch(`/api/v1/evaluate/runs/${encodeURIComponent(runId)}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
    return payload;
}

export async function getLocalDeploymentRun(runId) {
    const response = await fetch(`/api/v1/deployments/runs/${encodeURIComponent(runId)}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
    return payload;
}

export async function getDeploymentExecutions({ status, clusterId } = {}) {
    const query = new URLSearchParams();
    if (status) query.set('status', status);
    if (clusterId) query.set('cluster_id', clusterId);
    const suffix = query.size ? `?${query.toString()}` : '';
    const response = await fetch(`/api/v1/deployments/executions${suffix}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    if (!Array.isArray(payload.items)) throw new Error('Deployment execution list response is invalid');
    return payload.items;
}

export async function getClusterDeployments(clusterId) {
    const response = await fetch(`/api/v1/deployments/cluster/${encodeURIComponent(clusterId)}`);
    const payload = await response.json().catch(() => []);
    if (!response.ok) throw new Error(extractError(payload, response));
    if (!Array.isArray(payload)) throw new Error('Deployment list response is invalid');
    return payload;
}

export async function connectClusterDeployment(runId, caseId) {
    return post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/endpoint`, {});
}

export async function getClusterDeploymentMonitoring(clusterId) {
    const response = await fetch(`/api/v1/deployments/cluster/${encodeURIComponent(clusterId)}/monitoring`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    return payload;
}

export async function manageDeploymentMonitoring(clusterId, runId, caseId, action) {
    return post(
        `/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/monitoring/${encodeURIComponent(action)}?cluster_id=${encodeURIComponent(clusterId)}`,
        {},
    );
}

export async function getLocalDeploymentCase(runId, caseId) {
    const response = await fetch(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
    return payload;
}

export async function refreshLocalDeploymentCase(runId, caseId) {
    return post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/refresh`, {});
}

export async function stopLocalDeploymentCase(runId, caseId) {
    await rebindLocalDeploymentRun(runId);
    return post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/stop`, {});
}

export async function restartLocalDeploymentCase(runId, caseId) {
    await rebindLocalDeploymentRun(runId);
    return post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/restart`, {});
}

export async function cleanLocalDeploymentCase(runId, caseId, preserveRenderedOverlay = false) {
    await rebindLocalDeploymentRun(runId);
    return post(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/clean`, {
        preserve_rendered_overlay: preserveRenderedOverlay,
    });
}

export async function searchLocalDeploymentRuns(query) {
    const response = await fetch(`/api/v1/deployments/runs?query=${encodeURIComponent(query)}`);
    const payload = await response.json().catch(() => []);
    if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
    if (!Array.isArray(payload)) throw new Error('Deployment run list response is invalid');
    return payload;
}

export function fetchHostFingerprint(target) {
    return post('/api/remote-deploy/fingerprint', { target });
}

export function testRemoteTarget(target, password) {
    return post('/api/remote-deploy/test', {
        target,
        credentials: target.authMethod === 'password' ? { password } : {},
    });
}

export function deployRemote(plan, target, password) {
    return post('/api/remote-deploy/start', {
        plan,
        target,
        credentials: target.authMethod === 'password' ? { password } : {},
    });
}

function authenticated(path, namespace, target, password, extra = {}) {
    return post(path, {
        namespace,
        target,
        credentials: target.authMethod === 'password' ? { password } : {},
        ...extra,
    });
}

export function getRemoteDeploymentStatus(namespace, target, password) {
    return authenticated('/api/remote-deploy/status', namespace, target, password);
}

export function getRemoteDeploymentLogs(namespace, target, password, pod = '', tail = 100) {
    return authenticated('/api/remote-deploy/logs', namespace, target, password, { pod, tail });
}

export function teardownRemoteDeployment(namespace, target, password) {
    return authenticated('/api/remote-deploy/teardown', namespace, target, password);
}
