import { comparisonName, isTerminalEvaluationStatus } from "./domain.js";

export function deploymentCases(details = {}) {
    if (Array.isArray(details.cases)) {
        return details.cases.flatMap((entry) => {
            const evaluationCase = entry?.case || {};
            const deploymentRunId = evaluationCase.deployment_run_id;
            const cases = Array.isArray(entry?.deployment_cases) ? entry.deployment_cases : [];
            if (!cases.length) {
                return [{
                    id: evaluationCase.id,
                    guide: evaluationCase.kind === "baseline"
                        ? "baseline-vllm"
                        : evaluationCase.configuration?.guide || evaluationCase.spec?.guide,
                    status: evaluationCase.status,
                    deploymentRunId,
                    evaluationCase,
                    failure: evaluationCase.error ? { detail: evaluationCase.error } : undefined,
                    pendingDeployment: !deploymentRunId && !evaluationCase.error,
                }];
            }
            return cases.map((item) => ({
                ...item,
                deploymentStatus: item.status,
                status: isTerminalEvaluationStatus(evaluationCase.status) ? evaluationCase.status : item.status,
                deploymentRunId,
                evaluationCase,
                usedByEvaluation: item.id === evaluationCase.deployment_case_id,
            }));
        });
    }
    return (details.deployment?.cases || []).map((item) => ({
        ...item,
        deploymentRunId: details.deployment.id,
        evaluationCase: details.workflow,
    }));
}

export function extractBenchmarks(details = {}) {
    const items = [];
    if (Array.isArray(details.cases)) {
        for (const entry of details.cases) {
            const evaluationCase = entry?.case;
            if (!evaluationCase?.metrics) continue;
            const spec = evaluationCase.configuration || evaluationCase.spec || {};
            const benchmark = evaluationCase.benchmark || spec.benchmark || {};
            const isBaseline = evaluationCase.kind === "baseline";
            const deploymentKind = isBaseline
                ? comparisonName(evaluationCase.baseline_type || "direct-vllm")
                : spec.guide;
            const deploymentLabel = spec.guide_variant ? `${deploymentKind} · ${spec.guide_variant}` : deploymentKind;
            const deploymentCasesForEntry = Array.isArray(entry.deployment_cases) ? entry.deployment_cases : [];
            const usedDeployment = deploymentCasesForEntry.find((candidate) => candidate.id === evaluationCase.deployment_case_id)
                || deploymentCasesForEntry[0];
            items.push({
                id: evaluationCase.id,
                name: `${spec.model || "model"} · ${deploymentLabel || "guide"}`.trim(),
                model: spec.model,
                guide: deploymentLabel,
                guideId: spec.guide,
                configuration: spec,
                kind: evaluationCase.kind,
                replicas: spec.decode_replicas ?? spec.replicas,
                tp: spec.decode_tensor_parallel_size ?? spec.tensor_parallel_size,
                prefillReplicas: spec.prefill_replicas,
                prefillTp: spec.prefill_tensor_parallel_size,
                decodeReplicas: spec.decode_replicas,
                parallelism: benchmark.parallelism,
                workload: benchmark.workload,
                endpointKind: evaluationCase.endpoint_kind
                    || (isBaseline && evaluationCase.baseline_type === "direct-vllm" ? "direct" : "routed"),
                resources: usedDeployment?.resource_snapshot,
                metrics: evaluationCase.metrics,
            });
        }
    } else if (details.evaluation?.metrics) {
        const workflow = details.workflow || {};
        items.push({
            id: details.evaluation.id || workflow.id,
            name: `${workflow.model || "model"} · ${workflow.harness || ""}`.trim(),
            model: workflow.model,
            guide: workflow.harness,
            replicas: workflow.replicas,
            tp: workflow.tensor_parallel_size,
            metrics: details.evaluation.metrics,
        });
    }
    return items;
}
