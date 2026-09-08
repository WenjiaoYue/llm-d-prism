import assert from 'node:assert/strict';
import test from 'node:test';
import { createResourceLoader } from './resourceLoader.js';

test('workspace and editor share metadata requests; explicit refresh reloads them', async () => {
    let requests = 0;
    const load = createResourceLoader(async () => ({ revision: ++requests }));
    const [workspace, wizard] = await Promise.all([load(), load()]);
    assert.equal(workspace, wizard);
    assert.equal((await load()).revision, 1);
    assert.equal((await load({ refresh: true })).revision, 2);
});

test('a failed metadata request can be retried', async () => {
    let requests = 0;
    const load = createResourceLoader(async () => {
        if (++requests === 1) throw new Error('Network error');
        return 'catalog';
    });
    await assert.rejects(load(), /Network error/);
    assert.equal(await load(), 'catalog');
});
