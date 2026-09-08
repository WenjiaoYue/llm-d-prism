export function evaluationCapability(provider) {
    return provider?.evaluation || {};
}

export function defaultGuideVariant(provider, modelServer) {
    const variants = provider?.variants?.length ? provider.variants : modelServer?.variants || [];
    const preferred = evaluationCapability(provider).default_variant;
    if (preferred && variants.includes(preferred)) return preferred;
    return variants[0] === "." ? "" : variants[0] || "";
}

export function requiredBaselineTypes(provider) {
    return [...new Set(evaluationCapability(provider).required_baselines || [])];
}

export function evaluationGoals(provider) {
    const evaluation = evaluationCapability(provider);
    const goals = evaluation.goals || [];
    return goals.length ? goals : [{ id: "full-evaluation", label: "Full evaluation", recommended: true, description: "Run the Guide-recommended benchmark." }];
}

export function defaultEvaluationGoal(provider) {
    const evaluation = evaluationCapability(provider);
    return evaluation.default_goal || evaluationGoals(provider)[0].id;
}

export function scenariosForGoal(provider, goalId) {
    const goal = evaluationGoals(provider).find((item) => item.id === goalId) || evaluationGoals(provider)[0];
    const allScenarios = evaluationGoals(provider).flatMap((item) => item.scenarios || []);
    const selected = goal.scenarios || (goal.scenario_ids || []).map((id) => allScenarios.find((item) => item.id === id)).filter(Boolean);
    return selected.map((scenario) => ({
        id: scenario.id,
        name: scenario.name,
        description: scenario.description || "",
        requirement: scenario.requirement || "optional",
        benchmark: applyRecommendedWorkload({
            harness: "inference-perf", workload: "sanity_random.yaml", parallelism: 1,
            wait_timeout_seconds: 7200, warmup_requests: 2, matrix: [], concurrency_stages: [], shared_prefix: null,
            ...(scenario.benchmark || {}),
        }, { evaluation: { recommended_workload: scenario.benchmark?.shared_prefix ? { kind: "shared-prefix", shared_prefix: scenario.benchmark.shared_prefix } : scenario.benchmark?.matrix ? { kind: "matrix", matrix: scenario.benchmark.matrix, concurrency_stages: scenario.benchmark.concurrency_stages || [] } : {} } }),
        sla_targets: scenario.sla_targets || {},
    }));
}

export function evaluationEvidence(provider) {
    return evaluationCapability(provider).evidence || ["Performance", "Resources", "Candidate/baseline parity"];
}

export function evaluationValidation(provider) {
    return evaluationCapability(provider).validation || ["Guide capability", "Cluster binding", "Workload parity"];
}

export function comparisonArms(provider) {
    return evaluationCapability(provider).comparison_arms || requiredBaselineTypes(provider);
}

export function applyRecommendedWorkload(current, provider) {
    const base = current && typeof current === "object" ? current : {};
    const recommended = evaluationCapability(provider).recommended_workload || {};
    return {
        ...base,
        matrix: recommended.kind === "matrix" ? recommended.matrix || base.matrix || [] : [],
        concurrency_stages: recommended.kind === "matrix"
            ? recommended.concurrency_stages || base.concurrency_stages || []
            : [],
        shared_prefix: recommended.kind === "shared-prefix"
            ? recommended.shared_prefix || base.shared_prefix || null
            : null,
        workload_yaml: null,
    };
}

export function benchmarkWorkloadMode(benchmark) {
    if (benchmark?.shared_prefix) return "shared-prefix";
    if (benchmark?.matrix?.length) return "matrix";
    if (benchmark?.workload_yaml) return "yaml";
    return "profile";
}

export function configurationSummary(artifact, provider) {
    const configuration = artifact?.deployable_configuration || {};
    const content = configuration.content || {};
    const serving = content.decode || content.serving || {};
    const prefill = content.prefill || {};
    const variant = content.guideVariant || content.officialGuide?.source?.variant || "";
    return {
        guide: provider?.label || configuration.provider_ref || configuration.type || "Configuration",
        model: content.model?.name || "Unknown model",
        topology: prefill.replicaCount != null
            ? `${prefill.replicaCount}P×TP${prefill.tensorParallelSize ?? "—"} / ${serving.replicaCount ?? "—"}D×TP${serving.tensorParallelSize ?? "—"}`
            : `${serving.replicaCount ?? "—"} replica · TP${serving.tensorParallelSize ?? "—"}`,
        candidate: provider?.variant_labels?.[variant] || variant || "Default Guide topology",
        experimentVariable: evaluationCapability(provider).experiment_variable || "deployment configuration",
    };
}
