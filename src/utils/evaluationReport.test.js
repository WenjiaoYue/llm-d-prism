import assert from "node:assert";
import { buildEvaluationMarkdown, evaluationReportFilename } from "./evaluationReport.js";

const details = {
    workflow: { id: "run-1", name: "Qwen / Routing", status: "succeeded", created_at: "2026-09-02T00:00:00Z" },
    cases: [
        { case: { id: "guide", kind: "guide", status: "succeeded", configuration: { guide: "precise-prefix-cache-routing", model: "Qwen/Qwen3-32B" }, benchmark: { harness: "inference-perf", workload: "shared-prefix" } } },
        { case: { id: "base", kind: "baseline", baseline_type: "kubernetes-service", status: "succeeded", configuration: { model: "Qwen/Qwen3-32B" } } },
    ],
    report: {
        generated_at: "2026-09-02T01:00:00Z",
        comparisons: [{
            guide: "precise-prefix-cache-routing", baseline_type: "kubernetes-service",
            guide_metrics: { throughput_tps: 14892, ttft_ms: 190 },
            baseline_metrics: { throughput_tps: 6986, ttft_ms: 54600 },
            delta_percent: { throughput_tps: 113.2, ttft_ms: -99.7 },
            rate_stage_statistics: { rows: [{ rate: 60, duration: 60, ratio: { throughput_tps: 2.132, ttft_ms: 0.0035 } }] },
        }],
    },
};

const markdown = buildEvaluationMarkdown(details, "https://prism.example/report?evaluationId=run-1");
assert.match(markdown, /^# Qwen \/ Routing/m);
assert.match(markdown, /## Comparison summary/);
assert.match(markdown, /14,892 vs 6,986 \(\+113\.2%\)/);
assert.match(markdown, /## Shared-prefix rate ladder/);
assert.match(markdown, /Interactive report.*https:\/\/prism\.example/);
assert.strictEqual(evaluationReportFilename(details), "qwen-routing-benchmark-report.md");

console.log("evaluationReport tests passed");