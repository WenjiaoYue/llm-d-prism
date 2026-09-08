export const BUILT_IN_SUITES = [
    {
        id: "quick",
        name: "Quick validation",
        description: "Fast smoke test before longer measurements.",
        scenarios: [
            { id: "smoke", name: "Basic functionality", description: "Short single-user request flow.", isl: 128, osl: 64, concurrency: 1, requests: 10, ttft_ms: 500, tpot_ms: 50 },
        ],
    },
    {
        id: "interactive",
        name: "Interactive chat",
        description: "Single-user, multi-user, and burst-like chat loads.",
        scenarios: [
            { id: "single_user", name: "Single user", isl: 256, osl: 256, concurrency: 1, requests: 100, ttft_ms: 500, tpot_ms: 50 },
            { id: "multi_user", name: "Multi user", isl: 256, osl: 256, concurrency: 8, requests: 200, ttft_ms: 500, tpot_ms: 50 },
            { id: "traffic_spike", name: "Traffic spike", isl: 128, osl: 128, concurrency: 32, requests: 100, ttft_ms: 750, tpot_ms: 75 },
        ],
    },
    {
        id: "long_context",
        name: "Long context",
        description: "Measures medium through very-long prompt handling.",
        scenarios: [
            { id: "medium_context", name: "4K context", isl: 4096, osl: 512, concurrency: 2, requests: 30, ttft_ms: 5000, tpot_ms: 100 },
            { id: "long_context", name: "8K context", isl: 8192, osl: 512, concurrency: 1, requests: 20, ttft_ms: 5000, tpot_ms: 100 },
            { id: "very_long_context", name: "16K context", isl: 16384, osl: 256, concurrency: 1, requests: 10, ttft_ms: 8000, tpot_ms: 120 },
        ],
    },
    {
        id: "throughput",
        name: "Throughput sweep",
        description: "One exact token shape across increasing closed-loop concurrency.",
        scenarios: [
            { id: "throughput_sweep", name: "Concurrency sweep", isl: 128, osl: 64, concurrencyStages: [{ concurrency: 1, num_requests: 32 }, { concurrency: 16, num_requests: 96 }, { concurrency: 64, num_requests: 192 }, { concurrency: 128, num_requests: 256 }], throughput_min_tps: 0 },
        ],
    },
];

export function suiteScenarioPayload(scenario, defaults, benchmark) {
    const stages = scenario.concurrencyStages || [{
        concurrency: Number(scenario.concurrency || defaults.concurrency),
        num_requests: Number(scenario.requests || defaults.requests),
    }];
    return {
        id: scenario.id,
        name: scenario.name,
        description: scenario.description || "",
        benchmark: {
            harness: "inference-perf",
            workload: `${scenario.id}.yaml`,
            parallelism: Number(benchmark.parallelism ?? 1),
            wait_timeout_seconds: Number(benchmark.wait_timeout_seconds ?? 7200),
            matrix: [{ isl: Number(scenario.isl || defaults.isl), osl: Number(scenario.osl || defaults.osl) }],
            concurrency_stages: stages.map((stage) => ({ concurrency: Number(stage.concurrency), num_requests: Number(stage.num_requests) })),
            warmup_requests: Number(benchmark.warmup_requests ?? 2),
        },
        sla_targets: {
            ttft_ms: scenario.ttft_ms ? Number(scenario.ttft_ms) : null,
            ttft_percentile: "p99",
            tpot_ms: scenario.tpot_ms ? Number(scenario.tpot_ms) : null,
            tpot_percentile: "p99",
            throughput_min_tps: scenario.throughput_min_tps != null ? Number(scenario.throughput_min_tps) : null,
            success_rate_min_percent: 99,
        },
    };
}
