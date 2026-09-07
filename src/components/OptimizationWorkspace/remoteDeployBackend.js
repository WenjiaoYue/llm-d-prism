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
    return payload?.error || payload?.detail || payload?.title || `Request failed (${response.status})`;
}

// Builds an Error that keeps the RFC7807 problem details emitted by the
// deployment API so callers can react to `code` instead of parsing prose.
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

export async function listDeploymentExecutions({ query, statuses, status, clusterId, limit = 200, signal } = {}) {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    for (const value of statuses || []) {
        if (value) params.append('statuses', value);
    }
    if (clusterId) params.set('cluster_id', clusterId);
    if (query) params.set('query', query);
    if (limit) params.set('limit', String(limit));
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await fetch(`/api/v1/deployments/executions${suffix}`, { signal });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    if (!Array.isArray(payload.items)) throw new Error('Deployment execution list response is invalid');
    return payload.items;
}

export async function updateDeploymentMetadata(executionId, { displayName, description } = {}) {
    const body = {};
    if (displayName !== undefined) body.display_name = displayName;
    if (description !== undefined) body.description = description;
    const response = await fetch(`/api/v1/deployments/executions/${encodeURIComponent(executionId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await readJson(response);
    if (!response.ok) throw problemError(payload, response);
    return payload;
}

export async function deleteDeploymentExecution(executionId, { deleteNamespace } = {}) {
    const params = new URLSearchParams();
    if (deleteNamespace !== undefined) params.set('delete_namespace', deleteNamespace ? 'true' : 'false');
    const query = params.toString();
    const url = `/api/v1/deployments/executions/${encodeURIComponent(executionId)}${query ? `?${query}` : ''}`;
    const response = await fetch(url, { method: 'DELETE' });
    if (response.status === 204) return;
    const payload = await readJson(response);
    throw problemError(payload, response);
}

export async function getDeploymentExecutions({ status, clusterId } = {}) {
    return listDeploymentExecutions({ status, clusterId });
}

export async function getDeploymentExecution(executionId) {
    const response = await fetch(`/api/v1/deployments/executions/${encodeURIComponent(executionId)}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    return payload;
}

export async function getDeploymentExecutionPods(executionId) {
    const response = await fetch(`/api/v1/deployments/executions/${encodeURIComponent(executionId)}/pods`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    return payload;
}

export async function getDeploymentExecutionPodLogs(executionId, podName, { container, tail = 200, previous = false } = {}) {
    const params = new URLSearchParams();
    if (container) params.set('container', container);
    if (tail) params.set('tail', String(tail));
    if (previous) params.set('previous', 'true');
    const suffix = params.size ? `?${params.toString()}` : '';
    const response = await fetch(`/api/v1/deployments/executions/${encodeURIComponent(executionId)}/pods/${encodeURIComponent(podName)}/logs${suffix}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(extractError(payload, response));
    return payload;
}

export async function connectDeploymentExecution(executionId) {
    return post(`/api/v1/deployments/executions/${encodeURIComponent(executionId)}/endpoint`, {});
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

export function pendingDeploymentExecutions(runs, executionIds = new Set()) {
    return runs.flatMap((run) => (run.cases || [])
        .filter((deploymentCase) => !deploymentCase.execution_id && !executionIds.has(deploymentCase.execution_id))
        .map((deploymentCase) => {
            const configuration = run.source_configurations?.[deploymentCase.source_configuration_ordinal] || {};
            const content = configuration.content || {};
            const decode = content.decode || content.serving || {};
            const runtime = content.runtime || {};
            const customParameters = content.customParameters || [];
            const paramsMap = {};
            for (const p of customParameters) {
                if (p?.name) paramsMap[p.name] = p.value;
            }
            const provenance = deploymentCase.create_request?.provenance || run.provenance || {};
            return {
                execution_id: `pending:${run.id}:${deploymentCase.id}`,
                pending: true,
                status: deploymentCase.status || run.status || 'queued',
                cluster_id: provenance.cluster_server_id || run.provenance?.cluster_server_id || null,
                cluster_session_id: provenance.cluster_session_id || run.provenance?.cluster_session_id || null,
                name: provenance.deployment_name || provenance.model_market?.deployment_name || content.model?.name || 'Deployment',
                display_name: provenance.deployment_name || provenance.model_market?.deployment_name || '',
                description: deploymentCase.failure?.detail || 'Preparing deployment',
                model: content.model?.name || null,
                backend: 'vLLM',
                guide: deploymentCase.provider_ref || configuration.provider_ref || null,
                replicas: decode.replicaCount ?? null,
                tensor_parallel_size: decode.tensorParallelSize ?? null,
                max_model_len: decode.maxModelLen ?? null,
                gpu_memory_utilization: paramsMap['gpu-memory-utilization'] ?? null,
                enable_prefix_caching: paramsMap['enable-prefix-caching'] ?? null,
                max_num_seqs: paramsMap['max-num-seqs'] ?? null,
                max_num_batched_tokens: paramsMap['max-num-batched-tokens'] ?? null,
                storage_type: runtime.storageType || (runtime.storageVolumeId ? 'model-cache' : runtime.pvcName ? 'pvc' : runtime.mountPath ? 'local-cache' : null),
                storage_volume_id: runtime.storageVolumeId || null,
                mount_path: runtime.mountPath || null,
                pvc_name: runtime.pvcName || null,
                image: runtime.image || null,
                custom_parameters: customParameters,
                failure: deploymentCase.failure || null,
                preserve_deployment: false,
                created_at: run.created_at,
                updated_at: run.started_at || run.created_at,
            };
        }));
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
