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

import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import express from 'express';

import { simulationProxyRouter } from './simulation-proxy.ts';

type UpstreamCall = { method: string; url: string; body: string };

let upstream: http.Server;
let proxy: http.Server;
let proxyUrl = '';
let calls: UpstreamCall[] = [];
const defaultResponder = (req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ method: req.method }));
};
let respond = defaultResponder;

function listen(server: http.Server): Promise<number> {
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
}

before(async () => {
    upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk as Buffer));
        req.on('end', () => {
            calls.push({ method: req.method || '', url: req.url || '', body: Buffer.concat(chunks).toString() });
            respond(req, res);
        });
    });
    const upstreamPort = await listen(upstream);
    process.env.LLM_D_DEPLOY_API_URL = `http://127.0.0.1:${upstreamPort}`;

    const app = express();
    app.use(express.json());
    app.use(simulationProxyRouter);
    proxy = http.createServer(app);
    const proxyPort = await listen(proxy);
    proxyUrl = `http://127.0.0.1:${proxyPort}`;
});

after(async () => {
    await new Promise((resolve) => upstream.close(resolve));
    await new Promise((resolve) => proxy.close(resolve));
});

test('deployment list query parameters reach the upstream unchanged', async () => {
    calls = [];
    respond = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
    };

    const response = await fetch(`${proxyUrl}/api/v1/deployments/executions?query=qwen&statuses=ready&statuses=failed&limit=50`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { items: [] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, '/api/v1/deployments/executions?query=qwen&statuses=ready&statuses=failed&limit=50');
});

test('deployment metadata PATCH forwards the JSON body', async () => {
    calls = [];
    respond = (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ execution_id: 'exec-1', display_name: 'Prod', description: 'Serving traffic' }));
    };

    const response = await fetch(`${proxyUrl}/api/v1/deployments/executions/exec-1`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ display_name: 'Prod', description: 'Serving traffic' }),
    });

    assert.equal(response.status, 200);
    assert.equal(calls[0].method, 'PATCH');
    assert.equal(calls[0].url, '/api/v1/deployments/executions/exec-1');
    assert.deepEqual(JSON.parse(calls[0].body), { display_name: 'Prod', description: 'Serving traffic' });
});

test('deployment DELETE passes an empty 204 response through', async () => {
    calls = [];
    respond = (_req, res) => {
        res.writeHead(204);
        res.end();
    };

    const response = await fetch(`${proxyUrl}/api/v1/deployments/executions/exec-1`, { method: 'DELETE' });

    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(calls[0].url, '/api/v1/deployments/executions/exec-1');
});

test('deployment problem+json errors keep their status, content type and code', async () => {
    calls = [];
    respond = (_req, res) => {
        res.writeHead(409, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({
            type: 'about:blank',
            status: 409,
            title: 'Deployment in use',
            detail: 'deployment is in use by an active evaluation',
            code: 'deployment_in_use',
        }));
    };

    const response = await fetch(`${proxyUrl}/api/v1/deployments/executions/exec-1`, { method: 'DELETE' });

    assert.equal(response.status, 409);
    assert.match(response.headers.get('content-type') || '', /application\/problem\+json/);
    const payload = await response.json();
    assert.equal(payload.code, 'deployment_in_use');
    assert.equal(payload.detail, 'deployment is in use by an active evaluation');
});
