import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPlanningCluster, type DiscoveryResult } from './planningDiscovery.ts';

test('all four independent cluster reads start before any finishes', async () => {
    // eslint-disable-next-line no-unused-vars -- TypeScript function parameter names.
    const waiting: Array<(value: DiscoveryResult | null) => void> = [];
    const result = inspectPlanningCluster('cluster-a', async (cluster) => {
        assert.equal(cluster, 'cluster-a');
        return new Promise((resolve) => waiting.push(resolve));
    });
    assert.equal(waiting.length, 4);
    waiting[0]({ serverVersion: { gitVersion: 'v1' } });
    waiting[1]({ items: [] });
    waiting[2](null);
    waiting[3](null);
    assert.ok(await result);
});

test('a failed required cluster read must not be treated as a successful preflight', async () => {
    assert.equal(await inspectPlanningCluster(null, async (_, args) => args[1] === 'nodes' ? null : {}), null);
});
