import assert from "node:assert/strict";
import test from "node:test";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import BenchmarkPlanEditor from "./BenchmarkPlanEditor.jsx";

test("renders recommended rate stages while custom benchmark state is still null", () => {
    const benchmark = {
        harness: "inference-perf",
        shared_prefix: {
            num_groups: 2,
            num_prompts_per_group: 3,
            system_prompt_len: 128,
            question_len: 32,
            output_len: 16,
            stages: [{ rate: 1, duration: 30 }],
        },
    };
    const markup = renderToStaticMarkup(createElement(BenchmarkPlanEditor, {
        targetMode: "configurations",
        onEditTargets() {},
        selectedArtifacts: [],
        targetOptions: [],
        onToggleTarget() {},
        baselines: [],
        availableBaselines: [],
        setSelectedBaselines() {},
        readyDeployments: [],
        targetId: "",
        customEndpoint: "",
        sharedModel: "Qwen/Qwen3-8B",
        sharedRuntime: "vllm",
        cluster: {},
        clusterHardware: {},
        recommendedTests: [{ id: "recommended", name: "Recommended", benchmark }],
        selectedTestIds: ["recommended"],
        setSelectedTestIds() {},
        tests: [{ id: "recommended", name: "Recommended", benchmark }],
        recommendedBenchmark: benchmark,
        customBenchmark: null,
        setCustomBenchmark() {},
        workloadMode: "shared-prefix",
        selectWorkloadMode() {},
        minimumSuccessRate: 99,
        setMinimumSuccessRate() {},
        runCount: 1,
        runMatrix: [],
    }));

    assert.match(markup, /Rate 1/);
    assert.match(markup, /value="30"/);
});
