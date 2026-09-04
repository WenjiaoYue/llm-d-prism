// Presentation mapping for storage volume records returned by
// GET /api/v1/storage/volumes. Kept free of JSX and network code so the same
// rules can be reused by the table, the create wizard and the stat cards.

export const STORAGE_KIND_OPTIONS = ['local-disk', 'nfs', 'dynamic-pvc'];
export const STORAGE_STATUS_OPTIONS = ['pending', 'ready', 'failed', 'deleting'];

// Selectable storage purposes. Only "model-cache" is implemented today; the
// list is designed to grow (see llm_d_bench/storage/contracts.py
// StorageVolumePurpose) without needing UI rework.
export const PURPOSE_OPTIONS = ['model-cache'];

const PURPOSE_LABELS = {
    'model-cache': 'Model cache',
};

export function purposeLabel(purpose) {
    return PURPOSE_LABELS[purpose] || purpose || '—';
}

const KIND_LABELS = {
    'local-disk': 'Local disk',
    nfs: 'NFS',
    'dynamic-pvc': 'Dynamic PVC',
};

const STATUS_TONES = {
    ready: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-200',
    pending: 'border-amber-400/30 bg-amber-400/10 text-amber-200',
    failed: 'border-rose-400/30 bg-rose-400/10 text-rose-200',
    deleting: 'border-slate-400/30 bg-slate-400/10 text-slate-300',
};

// Pulsing status-dot colors, matching the dot used on the Deployments page.
const STATUS_DOT_CLASSES = {
    ready: 'bg-emerald-400',
    pending: 'bg-amber-400',
    failed: 'bg-red-400',
    deleting: 'bg-slate-500',
};

export function kindLabel(kind) {
    return KIND_LABELS[kind] || kind || '—';
}

export function statusLabel(status) {
    if (!status) return 'UNKNOWN';
    return String(status).toUpperCase();
}

export function statusTone(status) {
    return STATUS_TONES[status] || STATUS_TONES.deleting;
}

export function statusDotClass(status) {
    return STATUS_DOT_CLASSES[status] || STATUS_DOT_CLASSES.deleting;
}

export function volumeTitle(item) {
    return item?.name || item?.id || 'Storage volume';
}

export function shortId(id) {
    return String(id || '').slice(-8);
}

// Where a volume physically lives, for the table's location column.
export function volumeLocation(item) {
    if (!item) return '—';
    if (item.kind === 'local-disk' && item.localDisk) {
        return item.localDisk.hostPath;
    }
    if (item.kind === 'nfs' && item.nfs) {
        return `${item.nfs.server}:${item.nfs.path}`;
    }
    if (item.kind === 'dynamic-pvc' && item.dynamicPvc) {
        return `${item.dynamicPvc.storageClass} (${item.dynamicPvc.namespace})`;
    }
    return '—';
}

// Capacity is a declared value, not an enforced quota for local-disk/nfs (see
// specs/changes/storage-management-design.md section 5.2).
export function capacityLabel(item) {
    if (!item?.capacity) return '—';
    if (item.kind === 'nfs') return `${item.capacity} (declared, not enforced)`;
    return item.capacity;
}

// Client-side guard mirroring the backend rule: in-use volumes cannot be
// deleted. The server stays authoritative.
export function deletionBlockedReason(item) {
    const inUseCount = Number(item?.inUseCount || 0);
    if (inUseCount > 0) {
        return `Cannot delete: used by ${inUseCount} deployment${inUseCount === 1 ? '' : 's'}`;
    }
    return '';
}

export function summarizeStatuses(items) {
    const summary = { total: items.length, ready: 0, pending: 0, failed: 0, deleting: 0 };
    for (const item of items) {
        const status = item?.status;
        if (status && Object.prototype.hasOwnProperty.call(summary, status)) summary[status] += 1;
    }
    return summary;
}

export function clusterOptions(items) {
    return [...new Set(items.map((item) => item?.clusterId).filter(Boolean))].sort();
}

export function errorMessage(error, fallback = 'Request failed') {
    if (!error) return fallback;
    if (typeof error.details === 'string' && error.details) return error.details;
    return error.message || fallback;
}
