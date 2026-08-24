import assert from 'node:assert/strict';
import test from 'node:test';

import { createSubmitResultsHandler, SubmitDependencies } from './submit.ts';

const clientRunId = '11111111-1111-4111-8111-111111111111';
const clientCaseId = '22222222-2222-4222-8222-222222222222';
const serverRunId = '33333333-3333-4333-8333-333333333333';

function payload() {
    return {
        runId: clientRunId,
        runLabel: 'submit test',
        model_name: 'qwen3',
        hardware: { hardware_name: 'H100', accelerator_count: 8 },
        format: 'brv02' as const,
        entries: [{ run_id: clientCaseId, run_description: 'submit test', filename: 'stage.json', raw_report: {} }],
    };
}

function response() {
    let statusCode = 200;
    let body: unknown;
    const result = {
        status(code: number) {
            statusCode = code;
            return result;
        },
        json(value: unknown) {
            body = value;
            return result;
        },
    };
    return { result, read: () => ({ statusCode, body }) };
}

function dependencies(overrides: Partial<SubmitDependencies> = {}): SubmitDependencies {
    return {
        validateGitHubToken: async () => ({ username: 'unused', permission: 'user' }),
        writeResult: async () => undefined,
        deleteResult: async () => undefined,
        processSubmission: async () => ({ success: true, state: 'submitted_pending_review', errors: [], warnings: [] }),
        randomUUID: () => serverRunId,
        ...overrides,
    };
}

async function submit(handler: ReturnType<typeof createSubmitResultsHandler>, requestPayload = payload()) {
    const res = response();
    await handler(
        {
            headers: { 'x-prism-service-token': 'trusted-service-token' },
            query: {},
            body: requestPayload,
        } as never,
        res.result as never,
    );
    return res.read();
}

test('trusted service submission rewrites client identifiers before staging', async () => {
    const previous = process.env.PRISM_RESULT_SERVICE_TOKEN;
    process.env.PRISM_RESULT_SERVICE_TOKEN = 'trusted-service-token';
    try {
        const staged: unknown[] = [];
        const handler = createSubmitResultsHandler(dependencies({
            writeResult: async (_runId, stagedPayload) => { staged.push(structuredClone(stagedPayload)); },
        }));

        const result = await submit(handler);

        assert.equal(result.statusCode, 201);
        assert.deepEqual(result.body, {
            success: true,
            runId: serverRunId,
            oldRunId: clientRunId,
            state: 'submitted_pending_review',
            message: 'Benchmark result successfully submitted and promoted to review.',
        });
        const stagedPayload = staged[0] as ReturnType<typeof payload>;
        assert.equal(stagedPayload.runId, serverRunId);
        assert.notEqual(stagedPayload.entries[0].run_id, clientCaseId);
    } finally {
        process.env.PRISM_RESULT_SERVICE_TOKEN = previous;
    }
});

test('processing validation failure returns 400 without a successful submission response', async () => {
    const previous = process.env.PRISM_RESULT_SERVICE_TOKEN;
    process.env.PRISM_RESULT_SERVICE_TOKEN = 'trusted-service-token';
    try {
        const handler = createSubmitResultsHandler(dependencies({
            processSubmission: async () => ({ success: false, errors: ['invalid report'], warnings: ['missing field'] }),
        }));

        const result = await submit(handler);

        assert.equal(result.statusCode, 400);
        assert.deepEqual(result.body, {
            error: 'Validation failed during processing. Upload dropped.',
            details: ['invalid report'],
            warnings: ['missing field'],
        });
    } finally {
        process.env.PRISM_RESULT_SERVICE_TOKEN = previous;
    }
});

test('storage failures delete the rewritten server result and map to 502', async () => {
    const previous = process.env.PRISM_RESULT_SERVICE_TOKEN;
    process.env.PRISM_RESULT_SERVICE_TOKEN = 'trusted-service-token';
    try {
        const deleted: string[] = [];
        const handler = createSubmitResultsHandler(dependencies({
            writeResult: async () => { throw new Error('storage unavailable'); },
            deleteResult: async runId => { deleted.push(runId); },
        }));

        const result = await submit(handler);

        assert.equal(result.statusCode, 502);
        assert.deepEqual(result.body, {
            error: 'Failed to submit or process result in storage backend',
            details: 'storage unavailable',
        });
        assert.deepEqual(deleted, [serverRunId]);
    } finally {
        process.env.PRISM_RESULT_SERVICE_TOKEN = previous;
    }
});