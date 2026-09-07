// Coalesce metadata requests from the wizard and surrounding workspace.
// Failed loads remain retryable; callers can explicitly refresh the resource.
export function createResourceLoader(load, ttlMs = 60_000) {
    let cached = null;
    let expiresAt = 0;
    return ({ refresh = false } = {}) => {
        if (!refresh && cached && Date.now() < expiresAt) return cached;
        expiresAt = Number.POSITIVE_INFINITY;
        const pending = Promise.resolve().then(load).then((value) => {
            if (cached === pending) expiresAt = Date.now() + ttlMs;
            return value;
        }).catch((error) => {
            if (cached === pending) cached = null;
            throw error;
        });
        cached = pending;
        return pending;
    };
}
