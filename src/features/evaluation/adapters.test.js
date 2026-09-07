import assert from "node:assert/strict";
import test from "node:test";

import { deploymentCases, extractBenchmarks } from "./adapters.js";

test("normalizes a pending workflow case without a deployment", () => {
    const result = deploymentCases({ cases: [{ case: { id: "guide-1", kind: "guide", status: "queued", spec: { guide: "guide-a" } } }] });
    assert.equal(result.length, 1);
    assert.equal(result[0].guide, "guide-a");
    assert.equal(result[0].pendingDeployment, true);
});

test("keeps deployment lifecycle while evaluation remains active", () => {
    const result = deploymentCases({
        cases: [{
            case: { id: "guide-1", status: "benchmarking", deployment_run_id: "run-1", deployment_case_id: "case-1" },
            deployment_cases: [{ id: "case-1", status: "ready" }],
        }],
    });
    assert.equal(result[0].status, "ready");
    assert.equal(result[0].usedByEvaluation, true);
});

test("extracts a stable benchmark view model from workflow details", () => {
    const result = extractBenchmarks({
        cases: [{
            case: {
                id: "baseline-1",
                kind: "baseline",
                baseline_type: "direct-vllm",
                endpoint_kind: "direct",
                configuration: { model: "Qwen", replicas: 2, tensor_parallel_size: 4, benchmark: { workload: "smoke.yaml" } },
                metrics: { throughput_tps: 42 },
            },
            deployment_cases: [{ id: "deployment-1", resource_snapshot: { requested_gpus: 8 } }],
        }],
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].guide, "Prism plain vLLM reference");
    assert.equal(result[0].replicas, 2);
    assert.equal(result[0].metrics.throughput_tps, 42);
});

test("ignores incomplete cases without metrics", () => {
    assert.deepEqual(extractBenchmarks({ cases: [{ case: { id: "queued" } }] }), []);
});
