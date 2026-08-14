// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0

import { NextFunction, Request, Response, Router } from 'express';
import { validateGitHubToken } from './oauth.ts';

export const monitoringRouter = Router();
const authorizationCache = new Map<string, { permission: string; expiresAt: number }>();

async function requireMonitoringOperator(req: Request, res: Response, next: NextFunction) {
    if (process.env.SIMULATION_ALLOW_UNAUTHENTICATED === 'true') return next();
    const token = req.header('X-Prism-Github-Token');
    if (!token) return res.status(401).json({ detail: 'Monitoring operator authentication is required' });
    try {
        const cached = authorizationCache.get(token);
        let permission = cached?.expiresAt && cached.expiresAt > Date.now() ? cached.permission : null;
        if (!permission) {
            permission = (await validateGitHubToken(token)).permission;
            authorizationCache.set(token, { permission, expiresAt: Date.now() + 60_000 });
            if (authorizationCache.size > 256) {
                authorizationCache.delete(authorizationCache.keys().next().value as string);
            }
        }
        if (!['user', 'admin'].includes(permission)) {
            return res.status(403).json({ detail: 'Monitoring operator permission is required' });
        }
        return next();
    } catch {
        return res.status(401).json({ detail: 'Invalid monitoring operator credentials' });
    }
}

monitoringRouter.use('/api/monitoring', requireMonitoringOperator, async (req, res) => {
    const upstreamBase = process.env.MONITORING_API_URL
        || process.env.SIMULATION_API_URL
        || process.env.OPTIMALBENCH_URL
        || 'http://127.0.0.1:8081';
    const upstreamUrl = new URL(req.originalUrl, upstreamBase);
    const configuredTimeout = Number(process.env.MONITORING_PROXY_TIMEOUT_MS || 60_000);
    const timeout = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 60_000;
    const headers = new Headers({ accept: 'application/json' });
    const idempotencyKey = req.header('Idempotency-Key');
    if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey);
    let body: string | undefined;
    if (!['GET', 'HEAD'].includes(req.method)) {
        headers.set('content-type', 'application/json');
        body = JSON.stringify(req.body ?? {});
    }
    try {
        const upstream = await fetch(upstreamUrl, {
            method: req.method,
            headers,
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(timeout),
        });
        const text = await upstream.text();
        res.status(upstream.status);
        const contentType = upstream.headers.get('content-type');
        if (contentType) res.setHeader('content-type', contentType);
        return res.send(text);
    } catch (error) {
        const message = (error as Error).name === 'TimeoutError'
            ? 'Monitoring request timed out'
            : 'Monitoring service is unavailable';
        return res.status((error as Error).name === 'TimeoutError' ? 504 : 502).json({ detail: message });
    }
});
