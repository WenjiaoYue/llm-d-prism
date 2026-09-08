import assert from 'node:assert/strict';
import test from 'node:test';
import { readGuideSource } from './guideSourceFetch.ts';

test('proxy environments do not pay for a failed native fetch first', async () => {
    let directCalls = 0;
    const value = await readGuideSource('https://example.org/guide', { Accept: 'application/json' }, {
        environment: { HTTPS_PROXY: 'http://proxy.invalid' },
        direct: async () => { directCalls++; throw new Error('Direct connection blocked'); },
        proxyAware: async () => 'source',
    });
    assert.equal(value, 'source');
    assert.equal(directCalls, 0);
});

test('unproxied environments use native fetch and recover from a failed connection', async () => {
    let proxyCalls = 0;
    const proxyAware = async () => { proxyCalls++; return 'fallback'; };
    assert.equal(await readGuideSource('https://example.org/guide', {}, {
        environment: {}, direct: async () => new Response('direct'), proxyAware,
    }), 'direct');
    assert.equal(proxyCalls, 0);
    assert.equal(await readGuideSource('https://example.org/guide', {}, {
        environment: {}, direct: async () => { throw new Error('Network failure'); }, proxyAware,
    }), 'fallback');
    assert.equal(proxyCalls, 1);
});
