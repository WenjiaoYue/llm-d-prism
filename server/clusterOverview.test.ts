import assert from 'node:assert/strict';
import test from 'node:test';

import { ownsTunnelClient } from './clusterOverview.ts';

test('stale tunnel close callback cannot own a replacement client', () => {
    const previous = {};
    const replacement = {};

    assert.equal(ownsTunnelClient(replacement as never, previous as never), false);
    assert.equal(ownsTunnelClient(replacement as never, replacement as never), true);
});