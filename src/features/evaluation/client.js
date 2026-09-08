function problemMessage(payload, status) {
    const detail = payload?.detail || payload?.error;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) return detail.map((item) => {
        const location = Array.isArray(item?.loc) ? item.loc.filter((part) => part !== "body").join(" → ") : "";
        return `${location ? `${location}: ` : ""}${item?.msg || "Invalid request"}`;
    }).join("; ");
    return detail?.message || `Request failed (${status})`;
}

export async function evaluationApi(path, options = {}) {
    const response = await fetch(path, {
        headers: { "Content-Type": "application/json", ...(options.headers || {}) },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(problemMessage(payload, response.status));
        error.status = response.status;
        error.details = payload?.detail || payload?.error;
        throw error;
    }
    return payload;
}

export const listEvaluationWorkflows = () => evaluationApi("/api/v1/evaluate/workflow-runs");
export const listBenchmarkRuns = () => evaluationApi("/api/v1/evaluate/runs");

export function createEvaluation(request) {
    return evaluationApi("/api/v1/evaluate/evaluations", { method: "POST", body: JSON.stringify(request) });
}

export function createBenchmarkRun(request) {
    return evaluationApi("/api/v1/evaluate/runs", { method: "POST", body: JSON.stringify(request) });
}

export function getEvaluationDetails(evaluationId) {
    return evaluationApi(`/api/v1/evaluate/workflow-runs/${encodeURIComponent(evaluationId)}/details`);
}

export function runEvaluationAction(run, action) {
    const collection = run.kind === "workflow" ? "workflow-runs" : "runs";
    const suffix = action === "delete" ? "" : `/${encodeURIComponent(action)}`;
    return evaluationApi(`/api/v1/evaluate/${collection}/${encodeURIComponent(run.id)}${suffix}`, {
        method: action === "delete" ? "DELETE" : "POST",
    });
}

export function refreshDeploymentCase(runId, caseId) {
    return evaluationApi(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/refresh`, { method: "POST" });
}

export function getDeploymentCaseLogs(runId, caseId) {
    return evaluationApi(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/logs`);
}

export function bindDeploymentClusterSession(runId, clusterSessionId) {
    return evaluationApi(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cluster-session`, {
        method: "POST",
        body: JSON.stringify({ cluster_session_id: clusterSessionId }),
    });
}

export function runDeploymentCaseAction(runId, caseId, action, { modelToken = "" } = {}) {
    const operation = action === "delete" ? "clean" : action;
    const body = action === "delete"
        ? { preserve_rendered_overlay: false }
        : action === "restart" ? { model_token: modelToken || null } : undefined;
    return evaluationApi(`/api/v1/deployments/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}/${encodeURIComponent(operation)}`, {
        method: "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}
