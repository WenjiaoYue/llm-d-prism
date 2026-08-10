import { Request, Response, Router } from 'express';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const DEFAULT_TIMEOUT_MS = 10_000;
const ALLOWED_PATHS = new Set(['health', 'version', 'workloads', 'evaluate/templates', 'evaluate/guides', 'evaluate/runs', 'evaluate/runs:preview']);

export function isAllowedControlPlanePath(path: string, publicationEnabled: boolean): boolean {
    if (
        ALLOWED_PATHS.has(path)
        || /^evaluate\/runs\/[^/:]+(?:\/results)?$/.test(path)
        || /^evaluate\/runs\/[^/:]+\/cases\/[^/:]+\/diagnostics$/.test(path)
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

export function controlPlaneRequestPath(suffix: string, query: string): string {
    return `/api/v1/${suffix}${query}`;
}

function forwardControlPlaneRequest(baseUrl: string, path: string, method: string, body: string | undefined, requestId: string | undefined): Promise<{ status: number; contentType: string | undefined; requestId: string | undefined; body: string }> {
    const target = new URL(baseUrl);
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
        const upstream = send({
            hostname: target.hostname,
            port: target.port || undefined,
            protocol: target.protocol,
            method,
            path,
            headers: {
                'content-type': 'application/json',
                ...(requestId ? { 'x-request-id': requestId } : {}),
            },
        }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () => resolve({
                status: response.statusCode || 502,
                contentType: typeof response.headers['content-type'] === 'string' ? response.headers['content-type'] : undefined,
                requestId: typeof response.headers['x-request-id'] === 'string' ? response.headers['x-request-id'] : undefined,
                body: Buffer.concat(chunks).toString(),
            }));
        });
        upstream.on('error', reject);
        upstream.setTimeout(Number(process.env.LLM_D_BENCH_TIMEOUT_MS || DEFAULT_TIMEOUT_MS), () => upstream.destroy(new Error('request timed out')));
        if (body) upstream.write(body);
        upstream.end();
    });
}

export const controlPlaneRouter = Router();

controlPlaneRouter.all('/api/control-plane/*', async (req: Request, res: Response) => {
    const baseUrl = controlPlaneUrl();
    if (!baseUrl) {
        problem(res, 503, 'LLM_D_BENCH_URL is not configured');
        return;
    }
    let suffix: string;
    try {
        suffix = decodeURIComponent(req.params[0]);
    } catch {
        problem(res, 400, 'invalid control-plane path');
        return;
    }
    const publicationEnabled = process.env.PRISM_RESULT_PUBLICATION_ENABLED === 'true';
    if (!suffix || suffix.includes('..') || !isAllowedControlPlanePath(suffix, publicationEnabled)) {
        problem(res, 400, 'invalid control-plane path');
        return;
    }
    const requestId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : undefined;
    try {
        const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        const response = await forwardControlPlaneRequest(
            baseUrl,
            controlPlaneRequestPath(suffix, query),
            req.method,
            ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
            requestId,
        );
        const returnedRequestId = response.requestId;
        if (returnedRequestId) res.setHeader('x-request-id', returnedRequestId);
        res.status(response.status).type(response.contentType || 'application/json').send(response.body);
    } catch {
        problem(res, 502, 'the llm-d-bench control plane did not respond', requestId);
    }
});