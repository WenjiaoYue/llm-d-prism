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

// Published benchmark values supplied with the Tiered Prefix Cache report.
// Cache hit breakdown, KV transfer latency, and lifecycle counters are not part
// of the source benchmark, so the dashboard intentionally does not invent them.
const workload = {
    dataset: 'shared_prefix',
    numGroups: 15,
    promptsPerGroup: 5,
    systemPromptTokens: 4000,
    questionTokens: 256,
    outputTokens: 256,
};

const cache = {
    gpuCapacityTokens: 49856,
    cpuCapacityTokens: 291000,
    gpuCapacityBytes: 6.85 * 1024 ** 3,
    cpuCapacityBytes: 20 * 1024 ** 3,
    workingSetTokens: 98400,
};

export const TIERED_PREFIX_CACHE_BENCHMARK = [
    {
        tech: 'pure-vllm',
        setup: 'hbm',
        config: 'shared-prefix',
        workloadSize: 'shared-prefix',
        model: 'qwen3_8b',
        throughput: 3078.6,
        qps: 3,
        totalRate: null,
        inputRate: null,
        ttft: { mean: 28.01, p50: null, p90: null, p99: null },
        e2e: { mean: 103.30, p50: null, p90: null, p99: null },
        itl: {},
        tpot: {},
        ntpot: {},
        tp: 1,
        replicas: 1,
        gpu: 'Intel B60 XPU',
        engineLabel: 'vLLM',
        engineVersion: '',
        workload,
        cache,
        metricQps: { ttft: 1.5, e2e: 3, throughput: 3 },
    },
    {
        tech: 'llm-d-fs',
        setup: 'cpu',
        config: 'shared-prefix',
        workloadSize: 'shared-prefix',
        model: 'qwen3_8b',
        throughput: 4033.9,
        qps: 3,
        totalRate: null,
        inputRate: null,
        ttft: { mean: 11.27, p50: null, p90: null, p99: null },
        e2e: { mean: 77.17, p50: null, p90: null, p99: null },
        itl: {},
        tpot: {},
        ntpot: {},
        tp: 1,
        replicas: 1,
        gpu: 'Intel B60 XPU',
        engineLabel: 'vLLM',
        engineVersion: '',
        workload,
        cache,
        metricQps: { ttft: 1.5, e2e: 3, throughput: 3 },
    },
];
