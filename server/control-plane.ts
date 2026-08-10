import { Request, Response, Router } from 'express';

const DEFAULT_TIMEOUT_MS = 10_000;
const ALLOWED_PATHS = new Set(['health', 'version', 'evaluate/templates', 'evaluate/guides', 'evaluate/runs', 'evaluate/runs:preview']);

export function isAllowedControlPlanePath(path: string, publicationEnabled: boolean): boolean {
    if (
        ALLOWED_PATHS.has(path)
        || /^evaluate\/runs\/[^/:]+(?:\/results)?$/.test(path)
        || /^evaluate\/runs\/[^/:]+:cancel$/.test(path)
        || /^evaluate\/runs\/[^/:]+\/cases\/[^/:]+:retry$/.test(path)
    ) {
        return true;
    }
    if (!publicationEnabled) return false;
    return (
        /^evaluate\/runs\/[^/:]+\/publication$/.test(path)
        || /^evaluate\/runs\/[^/:]+:publish$/.test(path)
        || /^evaluate\/runs\/[^/:]+\/publications\/[^/:]+:retry$/.test(path)
    );
}

function controlPlaneUrl(): string | null {
    const rawUrl = process.env.LLM_D_BENCH_URL;
    if (!rawUrl) return null;
    try {
        const url = new URL(rawUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            return null;
        }
        return url.origin;
    } catch {
        return null;
    }
}

function problem(res: Response, status: number, detail: string, requestId?: string) {
    res.status(status).json({
        type: 'about:blank',
        title: 'control-plane unavailable',
        status,
        detail,
        code: 'control_plane_unavailable',
        ...(requestId ? { request_id: requestId } : {}),
    });
}

export const controlPlaneRouter = Router();

controlPlaneRouter.all('/api/control-plane/*', async (req: Request, res: Response) => {
    const baseUrl = controlPlaneUrl();
    if (!baseUrl) {
        problem(res, 503, 'LLM_D_BENCH_URL is not configured');
        return;
    }
    const suffix = req.params[0];
    const publicationEnabled = process.env.PRISM_RESULT_PUBLICATION_ENABLED === 'true';
    if (!suffix || suffix.includes('..') || !isAllowedControlPlanePath(suffix, publicationEnabled)) {
        problem(res, 400, 'invalid control-plane path');
        return;
    }
    const requestId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
    const timeout = AbortSignal.timeout(Number(process.env.LLM_D_BENCH_TIMEOUT_MS || DEFAULT_TIMEOUT_MS));
    try {
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        const response = await fetch(`${baseUrl}/api/v1/${suffix}${query}`, {
            method: req.method,
            headers: {
                'content-type': 'application/json',
                ...(requestId ? { 'x-request-id': requestId } : {}),
            },
            body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
            signal: timeout,
        });
        const body = await response.text();
        const returnedRequestId = response.headers.get('x-request-id');
        if (returnedRequestId) res.setHeader('x-request-id', returnedRequestId);
        res.status(response.status).type(response.headers.get('content-type') || 'application/json').send(body);
    } catch {
        problem(res, 502, 'the llm-d-bench control plane did not respond', requestId);
    }
});