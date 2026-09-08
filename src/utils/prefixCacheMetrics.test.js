import assert from 'node:assert';
import { buildCacheReport, formatBytes, formatCompact, percentChange } from './prefixCacheMetrics.js';

assert.strictEqual(percentChange(10, 4, true), 60);
assert.strictEqual(percentChange(100, 125), 25);
assert.strictEqual(percentChange(0, 10), null);
assert.strictEqual(formatBytes(20 * 1024 ** 3), '20 GiB');
assert.strictEqual(formatCompact(null), 'Not reported');

const report = buildCacheReport([
    {
        tech: 'pure-vllm', setup: 'hbm', workloadSize: '50k', throughput: 100,
        ttft: { mean: 10 }, e2e: { mean: 20 },
    },
    {
        tech: 'llm-d-fs', setup: 'cpu', workloadSize: '50k', throughput: 140,
        ttft: { mean: 4 }, e2e: { mean: 15 },
        workload: { numGroups: 15, promptsPerGroup: 5, systemPromptTokens: 4000, questionTokens: 256 },
        cache: {
            overallHitPercent: 85, gpuHitPercent: 50, cpuHitPercent: 35, missPercent: 15,
            gpuCapacityTokens: 49856, cpuCapacityTokens: 291000,
        },
    },
], '50k');

assert.strictEqual(report.ttftImprovement, 60);
assert.strictEqual(report.e2eImprovement, 25);
assert.strictEqual(report.throughputImprovement, 40);
assert.ok(Math.abs(report.capacityExpansion - (340856 / 49856)) < 0.0001);
assert.strictEqual(report.prefillTokensSaved, 240000);
assert.ok(Math.abs(report.prefillSavedPercent - (240000 / (15 * 5 * 4256) * 100)) < 0.0001);
assert.strictEqual(report.cache.cpuHitPercent, 35);

const missing = buildCacheReport([], '50k');
assert.strictEqual(missing.ttftImprovement, null);
assert.strictEqual(missing.cache.overallHitPercent, undefined);

console.log('prefixCacheMetrics tests passed');
