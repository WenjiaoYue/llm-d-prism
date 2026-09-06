// Presentation mapping for deployment records returned by
// GET /api/v1/deployments/executions. Kept free of JSX and network code so the
// same rules can be reused by the table, the detail modal and the stat cards.

export const STATUS_GROUPS = {
    ready: 'Ready',
    succeeded: 'Ready',
    partially_succeeded: 'Ready',

    deploying: 'In progress',
    rendered: 'In progress',
    validated: 'In progress',
    draft: 'In progress',
    rolling_back: 'In progress',
    queued: 'In progress',
    rendering: 'In progress',
    running: 'In progress',
    cancelling: 'In progress',

    failed: 'Failed',

    cleaned: 'Cleaned',
    cleaned_up: 'Cleaned',
    rolled_back: 'Cleaned',
    stopped: 'Cleaned',
    cancelled: 'Cleaned',
};

const STATUS_TONES = {
    Ready: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200',
    'In progress': 'border-sky-400/30 bg-sky-400/10 text-sky-200',
    Failed: 'border-rose-400/30 bg-rose-400/10 text-rose-200',
    Cleaned: 'border-slate-400/30 bg-slate-400/10 text-slate-400',
    Unknown: 'border-slate-400/30 bg-slate-400/10 text-slate-400',
};

// Pulsing status-dot colors, matching the dot used on the Clusters page.
const STATUS_DOT_CLASSES = {
    Ready: 'bg-emerald-400',
    'In progress': 'bg-sky-400',
    Failed: 'bg-red-400',
    Cleaned: 'bg-slate-500',
    Unknown: 'bg-slate-500',
};

// Statuses that still have an in-flight lifecycle transition.
const IN_PROGRESS_STATUSES = new Set(['deploying', 'rolling_back']);

export const STATUS_FILTER_OPTIONS = Object.keys(STATUS_GROUPS);

export function statusGroup(status) {
    return STATUS_GROUPS[status] || 'Unknown';
}

export function statusTone(status) {
    return STATUS_TONES[statusGroup(status)] || STATUS_TONES.Unknown;
}

export function statusLabel(status) {
    if (!status) return 'UNKNOWN';
    return String(status).replace(/_/g, ' ').toUpperCase();
}

export function statusDotClass(status) {
    return STATUS_DOT_CLASSES[statusGroup(status)] || STATUS_DOT_CLASSES.Unknown;
}

export function deploymentTitle(item) {
    return item?.display_name || item?.name || item?.model || item?.execution_id || 'Deployment';
}

export function deploymentKind(item) {
    const parts = [item?.backend, item?.guide].filter(Boolean);
    return parts.length ? parts.join(' · ') : '—';
}

export function deploymentEndpoint(item) {
    return item?.forwarded_endpoint || item?.endpoint || '';
}

export function deploymentInternalEndpoint(item) {
    return item?.endpoint || '';
}

export function deploymentLocalEndpoint(item) {
    return item?.forwarded_endpoint || '';
}

export function formatTimestamp(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export function shortId(executionId) {
    return String(executionId || '').slice(-8);
}

// Text the user must retype in the delete dialog. Display name when present so
// the confirmation matches what the row shows, otherwise the id suffix.
export function deleteConfirmationPhrase(item) {
    return item?.display_name?.trim() || shortId(item?.execution_id);
}

// Client-side guard mirroring the backend rules; the server stays authoritative.
export function deletionBlockedReason(item) {
    if (IN_PROGRESS_STATUSES.has(item?.status)) {
        return 'This deployment is still being created or rolled back. Wait for it to settle before deleting it.';
    }
    return '';
}

export function summarizeStatuses(items) {
    const summary = { total: items.length, Ready: 0, 'In progress': 0, Failed: 0, Cleaned: 0 };
    for (const item of items) {
        const group = statusGroup(item?.status);
        if (group in summary) {
            summary[group] += 1;
        } else {
            summary.Cleaned += 1;
        }
    }
    return summary;
}

export function clusterOptions(items) {
    return [...new Set(items.map((item) => item?.cluster_id).filter(Boolean))].sort();
}

export function errorMessage(error, fallback = 'Request failed') {
    if (!error) return fallback;
    if (typeof error.details === 'string' && error.details) return error.details;
    return error.message || fallback;
}
