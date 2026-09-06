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

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

export const percentChange = (baseline, optimized, lowerIsBetter = false) => {
    if (!finite(baseline) || !finite(optimized) || baseline === 0) return null;
    const change = ((optimized - baseline) / baseline) * 100;
    return lowerIsBetter ? -change : change;
};

export const formatCompact = (value, decimals = 1) => {
    if (!finite(value)) return 'Not reported';
    return Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: decimals }).format(value);
};

export const formatBytes = (bytes) => {
    if (!finite(bytes)) return 'Not reported';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes;
    let index = 0;
    while (Math.abs(value) >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    return `${value.toFixed(value >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
};

export const buildCacheReport = (runs, workloadSize) => {
    const selected = (runs || []).filter((run) => run.workloadSize === workloadSize);
    const baseline = selected.find((run) => run.tech === 'pure-vllm' && run.setup === 'hbm') || null;
    const optimized = selected.find((run) => run.tech === 'llm-d-fs' && run.setup === 'cpu')
        || selected.find((run) => run.setup === 'cpu')
        || selected.find((run) => run.tech !== 'pure-vllm')
        || null;
    const cacheRun = optimized || baseline;
    const cache = cacheRun?.cache || {};
    const workload = cacheRun?.workload || baseline?.workload || {};
    const ttftBaseline = baseline?.ttft?.mean ?? baseline?.ttft?.p50;
    const ttftOptimized = optimized?.ttft?.mean ?? optimized?.ttft?.p50;
    const e2eBaseline = baseline?.e2e?.mean ?? baseline?.e2e?.p50;
    const e2eOptimized = optimized?.e2e?.mean ?? optimized?.e2e?.p50;

    const totalCapacityTokens = [cache.gpuCapacityTokens, cache.cpuCapacityTokens, cache.storageCapacityTokens]
        .filter(finite)
        .reduce((sum, value) => sum + value, 0);
    const totalCapacityBytes = [cache.gpuCapacityBytes, cache.cpuCapacityBytes, cache.storageCapacityBytes]
        .filter(finite)
        .reduce((sum, value) => sum + value, 0);
    const baselineCapacityTokens = cache.gpuCapacityTokens;
    const baselineCapacityBytes = cache.gpuCapacityBytes;
    const capacityExpansion = finite(totalCapacityTokens) && totalCapacityTokens > 0 && finite(baselineCapacityTokens) && baselineCapacityTokens > 0
        ? totalCapacityTokens / baselineCapacityTokens
        : finite(totalCapacityBytes) && totalCapacityBytes > 0 && finite(baselineCapacityBytes) && baselineCapacityBytes > 0
            ? totalCapacityBytes / baselineCapacityBytes
            : null;

    let prefillSavedPercent = cache.prefillSavedPercent;
    let prefillTokensSaved = cache.prefillTokensSaved;
    const groups = workload.numGroups;
    const promptsPerGroup = workload.promptsPerGroup;
    const systemTokens = workload.systemPromptTokens;
    if (!finite(prefillTokensSaved) && finite(groups) && finite(promptsPerGroup) && finite(systemTokens)) {
        prefillTokensSaved = groups * Math.max(0, promptsPerGroup - 1) * systemTokens;
    }
    if (!finite(prefillSavedPercent) && finite(prefillTokensSaved) && finite(groups) && finite(promptsPerGroup)) {
        const inputPerRequest = (systemTokens || 0) + (workload.questionTokens || 0);
        const totalInput = groups * promptsPerGroup * inputPerRequest;
        if (totalInput > 0) prefillSavedPercent = (prefillTokensSaved / totalInput) * 100;
    }

    return {
        baseline,
        optimized,
        cache,
        workload,
        ttftImprovement: percentChange(ttftBaseline, ttftOptimized, true),
        e2eImprovement: percentChange(e2eBaseline, e2eOptimized, true),
        throughputImprovement: percentChange(baseline?.throughput, optimized?.throughput),
        capacityExpansion,
        prefillTokensSaved,
        prefillSavedPercent,
        totalCapacityTokens: totalCapacityTokens || null,
        totalCapacityBytes: totalCapacityBytes || null,
    };
};
