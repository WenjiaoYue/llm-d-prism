import assert from 'node:assert/strict';
import test from 'node:test';

import { buildNavigationSearch, resolveNavigationView } from './navigationContext.js';

test('navigation preserves global context and existing query parameters', () => {
  const search = '?view=benchmark-browser&cluster=kind-optimalbench&model=qwen3&deployment=guide-a&workload=interactive&start=2026-08-01T00%3A00%3A00Z&end=2026-08-10T00%3A00%3A00Z&timezone=UTC&f_model=existing';
  const params = new URLSearchParams(buildNavigationSearch(search, 'optimization-evaluate'));

  assert.equal(params.get('view'), 'optimization-evaluate');
  assert.equal(params.get('cluster'), 'kind-optimalbench');
  assert.equal(params.get('model'), 'qwen3');
  assert.equal(params.get('deployment'), 'guide-a');
  assert.equal(params.get('workload'), 'interactive');
  assert.equal(params.get('start'), '2026-08-01T00:00:00Z');
  assert.equal(params.get('end'), '2026-08-10T00:00:00Z');
  assert.equal(params.get('timezone'), 'UTC');
  assert.equal(params.get('f_model'), 'existing');
});

test('navigation preserves legacy view aliases and Optimization deep links', () => {
  assert.equal(resolveNavigationView('?view=benchmark-comparison'), 'benchmark-browser');
  assert.equal(resolveNavigationView('?view=manage-benchmarks'), 'results-store');
  assert.equal(resolveNavigationView('?view=optimization-cluster'), 'clusters');
  assert.equal(resolveNavigationView('?view=optimization-evaluate'), 'optimization-evaluate');
});

test('navigation writes the canonical Clusters view id', () => {
  const params = new URLSearchParams(buildNavigationSearch('?view=optimization-evaluate', 'clusters'));
  assert.equal(params.get('view'), 'clusters');
});

test('navigation applies an explicit Catalog workload selection', () => {
  const params = new URLSearchParams(buildNavigationSearch('?view=optimization-evaluate&workload=interactive-short', 'workload-catalog', { workload: 'decode-heavy' }));

  assert.equal(params.get('view'), 'workload-catalog');
  assert.equal(params.get('workload'), 'decode-heavy');
});