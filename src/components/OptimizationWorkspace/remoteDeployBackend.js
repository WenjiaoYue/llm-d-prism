// Remote deployment API client. Passwords are accepted only as per-request
// credentials and are never returned by the server or persisted by the workflow.

async function post(path, body) {
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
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
