// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Request, Response, Router } from 'express';
import { clusterSessionKubeconfig } from './clusterSession.ts';

export const simulationProxyRouter = Router();

function problem(res: Response, status: number, title: string, detail: string, code: string) {
    return res.status(status).type('application/problem+json').json({ type: 'about:blank', status, title, detail, code });
}

simulationProxyRouter.use([
    '/api/simulation', '/api/cluster', '/api/cluster-overview',
    '/api/v1/configurations', '/api/v1/cluster', '/api/v1/simulation', '/api/v1/deployments', '/api/v1/evaluate',
    '/api/v1/storage',
    '/api/v1/model-cache',
], async (req, res) => {
    const canonicalPath = req.originalUrl
        .replace(/^\/api\/v1\/cluster(?=\/|\?|$)/, '/api/cluster')
        .replace(/^\/api\/v1\/simulation(?=\/|\?|$)/, '/api/simulation');
    const upstreamBase = canonicalPath.startsWith('/api/v1/')
        ? process.env.LLM_D_DEPLOY_API_URL
            || process.env.SIMULATION_API_URL
            || process.env.OPTIMALBENCH_URL
            || 'http://127.0.0.1:8081'
        : process.env.SIMULATION_API_URL
            || process.env.OPTIMALBENCH_URL
            || 'http://127.0.0.1:8081';
    const upstreamUrl = new URL(canonicalPath, upstreamBase);
    const configuredTimeout = Number(process.env.SIMULATION_PROXY_TIMEOUT_MS || 3_600_000);
    const timeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 3_600_000;
    const headers = new Headers({ accept: req.header('accept') || 'application/json' });
    let body: string | ReadableStream | undefined;
    if (!['GET', 'HEAD'].includes(req.method)) {
        const contentType = req.header('content-type') || '';
        if (contentType.startsWith('multipart/form-data')) {
            // Forward raw multipart bodies (e.g. kubeconfig uploads) untouched.
            headers.set('content-type', contentType);
            body = Readable.toWeb(req) as unknown as ReadableStream;
        } else {
            headers.set('content-type', 'application/json');
            const requestBody = req.body ?? {};
            if (req.originalUrl === '/api/v1/deployments/runs' && requestBody?.provenance?.cluster_session_id) {
                if (!clusterSessionKubeconfig(requestBody.provenance.cluster_session_id)) {
                    return problem(res, 409, 'Cluster session unavailable', 'Connect the selected cluster before deploying', 'cluster_session_unavailable');
                }
            }
            body = JSON.stringify(requestBody);
        }
    }
    try {
        const upstream = await fetch(upstreamUrl, {
            method: req.method,
            headers,
            body,
            duplex: 'half',
            redirect: 'manual',
            signal: AbortSignal.timeout(timeout),
        } as RequestInit);
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) res.setHeader('content-type', contentType);
        if (!upstream.body) return res.end();
        await pipeline(Readable.fromWeb(upstream.body as never), res);
    } catch (error) {
        const message = (error as Error).name === 'TimeoutError'
            ? 'Simulation request timed out'
            : 'Simulation service is unavailable';
        if (res.headersSent) {
            res.destroy(error as Error);
            return;
        }
        return problem(res, 502, 'Upstream service unavailable', message, 'upstream_unavailable');
    }
});
