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

import { Request, Response } from 'express';
import crypto from 'crypto';
import { validateGitHubToken } from '../../oauth.ts';
import { writeResult, deleteResult } from '../gcs.ts';
import { processSubmission } from '../processing.ts';
import { PrismSubmissionState, PrismResultPayload } from '../api.ts';

export interface SubmitDependencies {
    validateGitHubToken: typeof validateGitHubToken;
    writeResult: typeof writeResult;
    deleteResult: typeof deleteResult;
    processSubmission: typeof processSubmission;
    randomUUID: () => string;
}

const defaultDependencies: SubmitDependencies = {
    validateGitHubToken,
    writeResult,
    deleteResult,
    processSubmission,
    randomUUID: crypto.randomUUID,
};

export interface ResultsSubmitResponse {
    success: boolean;
    runId: string;
    oldRunId?: string;
    state: PrismSubmissionState;
    message: string;
}

interface ResultsSubmitErrorResponse {
    error: string;
    details?: unknown;
    warnings?: unknown;
    state?: PrismSubmissionState;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * POST /api/results
 *
 * Submits a benchmark result bundle to the active results store.
 *
 * - **Headers:** `X-Prism-Github-Token: <access_token>` (required)
 * - **Authorization Rules:** Only allowlisted contributors (with role `user` or `admin`) can submit benchmark results.
 * - **Request Format:** A JSON object representing the benchmark run upload payload matching the `PrismResultPayload` interface (see api.ts).
 * - **Response Format:** A JSON object confirming the submission status. All internal IDs (including top-level `runId` and nested entry `run_id`s) are regenerated on the server to prevent ID collisions. The response includes the new server-generated `runId`, the client-supplied `oldRunId` (if one was sent), the final promoted state (`submitted_pending_review`), and a success message.
 */
export function createSubmitResultsHandler(dependencies: SubmitDependencies = defaultDependencies) {
    return async function submitResultsHandler(
    req: Request<Record<string, never>, ResultsSubmitResponse | ResultsSubmitErrorResponse, PrismResultPayload>,
    res: Response<ResultsSubmitResponse | ResultsSubmitErrorResponse>
) {
    // 1. Authenticate user
    const token = req.headers['x-prism-github-token'] as string | undefined;
    const serviceToken = req.headers['x-prism-service-token'] as string | undefined;
    const configuredServiceToken = process.env.PRISM_RESULT_SERVICE_TOKEN;
    const isTrustedService = Boolean(
        configuredServiceToken && serviceToken
        && crypto.timingSafeEqual(
            crypto.createHash('sha256').update(serviceToken).digest(),
            crypto.createHash('sha256').update(configuredServiceToken).digest(),
        ),
    );
    if (!token && !isTrustedService) {
        return res.status(401).json({ error: 'Authentication required. Missing session token.' });
    }

    let username = 'control-plane';
    let permission = isTrustedService ? 'admin' : 'none';

    if (!isTrustedService) {
        try {
            const authResult = await dependencies.validateGitHubToken(token!);
            username = authResult.username;
            permission = authResult.permission;
        } catch (error: unknown) {
            return res.status(401).json({ error: 'Invalid or expired session token.', details: errorMessage(error) });
        }
    }

    // 2. Authorization check
    if (permission !== 'user' && permission !== 'admin') {
        return res.status(403).json({ error: 'Forbidden. Contributor is not allowlisted to submit benchmarks.' });
    }

    // 3. Prepare request payload
    const uploadData = req.body;
    if (!uploadData) {
        return res.status(400).json({ error: 'Missing upload payload.' });
    }

    const clientRunId = uploadData.runId || '';

    // Now generate Prism server-side internal IDs (replacing client-supplied IDs)
    const serverRunId = dependencies.randomUUID();
    uploadData.runId = serverRunId;

    if (uploadData.entries && Array.isArray(uploadData.entries)) {
        for (const entry of uploadData.entries) {
            entry.run_id = crypto.randomUUID();
        }
    }

    // 4. Enrich payload with author & time metadata
    // Determine target visibility state ('unlisted' vs default 'submitted_pending_review')
    const rawTargetState = req.query.targetState as string | undefined;
    const targetState: PrismSubmissionState = rawTargetState === 'unlisted' ? 'unlisted' : 'submitted_pending_review';

    uploadData.github_author = { username };
    uploadData.submitted_at = new Date().toISOString();

    try {
        // Use GCS storage service layer to stage the initial submission
        const initialState: PrismSubmissionState = 'submitted_pending_processing';
        await dependencies.writeResult(serverRunId, uploadData, initialState, username);

        // 5. Run automated validation and promotion processing synchronously for now
        const processingResult = await dependencies.processSubmission(serverRunId, targetState);

        if (!processingResult.success) {
            return res.status(400).json({
                error: 'Validation failed during processing. Upload dropped.',
                details: processingResult.errors,
                warnings: processingResult.warnings
            });
        }

        const successMessage = processingResult.state === 'unlisted'
            ? 'Benchmark result successfully processed and saved as unlisted.'
            : 'Benchmark result successfully submitted and promoted to review.';

        res.status(201).json({
            success: true,
            runId: serverRunId,
            oldRunId: clientRunId,
            state: processingResult.state,
            message: successMessage
        });

    } catch (error: unknown) {
        console.error('[Results Submit API Error]', error);
        if (serverRunId) {
            await dependencies.deleteResult(serverRunId).catch((cleanupErr) => {
                console.error('[Results Submit API Cleanup Error]', cleanupErr);
            });
        }
        res.status(502).json({ error: 'Failed to submit or process result in storage backend', details: errorMessage(error) });
    };
    };
}

export const submitResultsHandler = createSubmitResultsHandler();
