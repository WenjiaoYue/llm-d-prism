import { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, ArrowLeft, Boxes, BrainCircuit, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Cpu, Database, FileText, Gauge, Network, Pause, RefreshCw, RotateCcw, Send, Server, Sparkles, Square, Terminal, TrendingUp, Trash2 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, PolarAngleAxis, PolarGrid, Radar, RadarChart, ResponsiveContainer, Scatter, ScatterChart, Tooltip as RechartsTooltip, XAxis, YAxis } from "recharts";
import { getParetoFrontier } from "../utils/dashboardHelpers";

const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "cleaned"]);
const SHOW_LLM_PERFORMANCE_UNDER_LOAD = false;

async function api(path, options = {}) {
    const response = await fetch(path, { headers: { "Content-Type": "application/json" }, ...options });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || payload.error || `Request failed (${response.status})`);
    return payload;
}

function tone(status) {
    if (["succeeded", "ready"].includes(status)) return "border-emerald-500/30 bg-emerald-500/10 text-emerald-200";
    if (["failed", "cancelled"].includes(status)) return "border-red-500/30 bg-red-500/10 text-red-200";
    if (["running", "benchmarking", "deploying"].includes(status)) return "border-cyan-500/30 bg-cyan-500/10 text-cyan-200";
    if (status === "stopped") return "border-amber-500/30 bg-amber-500/10 text-amber-200";
    return "border-amber-500/30 bg-amber-500/10 text-amber-200";
}

function comparisonName(type) {
    return {
        'direct-vllm': 'Prism plain vLLM reference',
        'router-neutral': 'Prism neutral-router reference',
        'optimized-baseline': 'llm-d optimized-baseline Guide',
        'kubernetes-service': 'Kubernetes Service round-robin',
    }[type] || type;
}

function DiagnosticBlock({ title, value }) {
    if (!value) return null;
    return <div className="border-t border-slate-800 pt-3"><h3 className="mb-2 flex items-center gap-2 text-xs font-semibold text-slate-300"><Terminal className="h-3.5 w-3.5 text-cyan-300" />{title}</h3><pre className="max-h-64 overflow-auto bg-black/30 p-3 text-[11px] leading-5 text-slate-400">{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</pre></div>;
}

function deploymentCases(details) {
    if (details.cases) {
        return details.cases.flatMap((entry) => {
            const deploymentRunId = entry.case.deployment_run_id;
            const cases = entry.deployment_cases || [];
            if (!cases.length) return [{
                id: entry.case.id,
                guide: entry.case.kind === "baseline" ? "baseline-vllm" : entry.case.configuration?.guide || entry.case.spec?.guide,
                status: entry.case.status,
                deploymentRunId,
                evaluationCase: entry.case,
                failure: entry.case.error ? { detail: entry.case.error } : undefined,
                pendingDeployment: !deploymentRunId && !entry.case.error,
            }];
            return cases.map((item) => ({
                ...item,
                deploymentStatus: item.status,
                status: terminalStatuses.has(entry.case.status) ? entry.case.status : item.status,
                deploymentRunId,
                evaluationCase: entry.case,
                usedByEvaluation: item.id === entry.case.deployment_case_id,
            }));
        });
    }
    return (details.deployment?.cases || []).map((item) => ({
        ...item,
        deploymentRunId: details.deployment.id,
        evaluationCase: details.workflow,
    }));
}

function extractBenchmarks(details) {
    const items = [];
    if (details.cases) {
        for (const entry of details.cases) {
            const caseMetrics = entry.case?.metrics || entry.evaluation?.metrics || {};
            const matrixResults = entry.case?.matrix_results || entry.evaluation?.matrix_results || [];
            const spec = entry.case.configuration || entry.case.spec || {};
            const benchmark = entry.case.benchmark || spec.benchmark || {};
            const isBaseline = entry.case.kind === "baseline";
            const deploymentKind = isBaseline ? comparisonName(entry.case.baseline_type || "direct-vllm") : spec.guide;
            const deploymentLabel = spec.guide_variant ? `${deploymentKind} · ${spec.guide_variant}` : deploymentKind;
            const usedDeployment = (entry.deployment_cases || []).find((candidate) => candidate.id === entry.case.deployment_case_id)
                || entry.deployment_cases?.[0];
            const common = {
                id: entry.case.id,
                name: `${spec.model || "model"} · ${deploymentLabel || "guide"}`.trim(),
                model: spec.model,
                guide: deploymentLabel,
                kind: entry.case.kind,
                replicas: spec.decode_replicas || spec.replicas,
                tp: spec.decode_tensor_parallel_size || spec.tensor_parallel_size,
                prefillReplicas: spec.prefill_replicas,
                decodeReplicas: spec.decode_replicas,
                parallelism: benchmark.parallelism,
                workload: benchmark.workload,
                endpointKind: entry.case.endpoint_kind || (isBaseline && entry.case.baseline_type === "direct-vllm" ? "direct" : "routed"),
                resources: usedDeployment?.resource_snapshot,
            };
            if (matrixResults.length) {
                for (const [pointIndex, point] of matrixResults.entries()) {
                    const stages = point.stage_metrics?.length ? point.stage_metrics : [{ metrics: point.metrics }];
                    for (const [stageIndex, stage] of stages.entries()) {
                        if (!stage.metrics) continue;
                        const dimensions = [`ISL ${point.isl}`, `OSL ${point.osl}`];
                        if (stage.concurrency != null) dimensions.push(`C ${stage.concurrency}`);
                        items.push({
                            ...common,
                            id: `${entry.case.id}:matrix-${pointIndex}:stage-${stageIndex}`,
                            name: `${common.name} · ${dimensions.join(" · ")}`,
                            parallelism: stage.concurrency ?? common.parallelism,
                            metrics: { ...caseMetrics, ...point.metrics, ...stage.metrics },
                        });
                    }
                }
            } else if (Object.keys(caseMetrics).length) {
                items.push({ ...common, metrics: caseMetrics });
            }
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

const METRIC_FIELDS = [
    { key: "throughput_tps", label: "Output throughput", unit: "tok/s", betterHigher: true },
    { key: "input_throughput_tps", label: "Input throughput", unit: "tok/s", betterHigher: true },
    { key: "throughput_rps", label: "Request rate", unit: "req/s", betterHigher: true },
    { key: "ttft_ms", label: "Mean TTFT", unit: "ms", betterHigher: false },
    { key: "itl_ms", label: "Next token latency (ITL)", unit: "ms", betterHigher: false },
    { key: "tpot_ms", label: "Mean TPOT", unit: "ms", betterHigher: false },
    { key: "request_latency_ms", label: "Mean end-to-end", unit: "ms", betterHigher: false },
    { key: "success_rate", label: "Success rate", unit: "%", betterHigher: true },
    { key: "error_rate", label: "Error rate", unit: "%", betterHigher: false },
    { key: "benchmark_time_seconds", label: "Benchmark time", unit: "s", betterHigher: false },
];

function formatMetric(value) {
    if (typeof value !== "number" || Number.isNaN(value)) return "-";
    if (value >= 1000) return value.toLocaleString(undefined, { maximumFractionDigits: 0 });
    if (value >= 10) return value.toLocaleString(undefined, { maximumFractionDigits: 1 });
    return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function deltaTone(delta, betterHigher) {
    if (typeof delta !== "number" || Number.isNaN(delta) || delta === 0) return "text-slate-400";
    const improved = betterHigher ? delta > 0 : delta < 0;
    return improved ? "text-emerald-300" : "text-red-300";
}

function BenchmarkPanel({ benchmarks }) {
    const withMetrics = benchmarks.filter((item) => item.metrics && METRIC_FIELDS.some((field) => typeof item.metrics[field.key] === "number"));
    if (!withMetrics.length) return null;
    return <section className="space-y-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-cyan-300" />Performance</h2>
        <div className="grid gap-3 lg:grid-cols-2 xl:grid-cols-3">
            {withMetrics.map((item) => <article key={item.id} className="rounded-2xl border border-slate-800/80 bg-[#090e18] p-4 shadow-lg">
                <div className="flex items-start justify-between gap-2">
                    <b className="min-w-0 flex-1 truncate text-sm">{item.name || item.model || item.id}</b>
                    {item.guide && <span className="shrink-0 border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-200">{item.guide}</span>}
                </div>
                <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-slate-500">
                    {item.tp != null && <span className="border border-slate-700 px-1.5 py-0.5">TP {item.tp}</span>}
                    {item.replicas != null && <span className="border border-slate-700 px-1.5 py-0.5">Replicas {item.replicas}</span>}
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3">
                    {METRIC_FIELDS.map((field) => <div key={field.key}>
                        <p className="text-[10px] uppercase text-slate-500">{field.label}</p>
                        <p className="mt-0.5 text-sm text-slate-200">{formatMetric(item.metrics[field.key])}<span className="ml-1 text-[10px] text-slate-500">{typeof item.metrics[field.key] === "number" ? field.unit : ""}</span></p>
                    </div>)}
                </div>
            </article>)}
        </div>
    </section>;
}

function percentile(metrics, family, key) {
    return metrics?.latency_distributions?.[family]?.[key];
}

function scoreFor(metrics) {
    if (!metrics) return null;
    const reliability = typeof metrics.success_rate === "number" ? metrics.success_rate : 100;
    const tailPenalty = Math.min(25, Math.max(0, ((percentile(metrics, "ttft", "p95_ms") || metrics.ttft_ms || 0) - 200) / 40));
    const errorPenalty = Math.min(35, (metrics.error_rate || 0) * 3.5);
    return Math.max(0, Math.min(100, Math.round(reliability - tailPenalty - errorPenalty)));
}

function DeploymentScorecard({ benchmarks, workflow }) {
    const candidates = benchmarks.filter((item) => item.guide !== "baseline-vllm" && item.metrics);
    const item = candidates[0] || benchmarks.find((entry) => entry.metrics);
    if (!item) return null;
    const metrics = item.metrics;
    const score = scoreFor(metrics);
    const healthy = workflow.status === "succeeded" && (metrics.error_rate || 0) < 1;
    const ttftP95 = percentile(metrics, "ttft", "p95_ms");
    const itlP95 = percentile(metrics, "itl", "p95_ms");
    const reliability = typeof metrics.success_rate === "number" ? metrics.success_rate : 100;
    const tailPenalty = Math.min(25, Math.max(0, ((ttftP95 || metrics.ttft_ms || 0) - 200) / 40));
    const errorPenalty = Math.min(35, (metrics.error_rate || 0) * 3.5);
        return <section className="overflow-hidden rounded-2xl border border-cyan-500/25 bg-gradient-to-br from-[#090e18] via-[#090e18] to-cyan-950/30 shadow-[0_20px_60px_rgba(2,6,23,.35)]">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 p-5">
            <div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-cyan-300">Deployment intelligence</p><h2 className="mt-2 text-xl font-semibold">{item.model || "Model"} · {item.guide || "llm-d"}</h2><p className="mt-1 text-xs text-slate-500">{item.workload || "Benchmark workload"} · TP {item.tp || 1} · {item.replicas || 1} replica{item.replicas === 1 ? "" : "s"}</p></div>
            <div className="flex gap-5 text-right"><div><p className="text-[10px] uppercase text-slate-500">Deployment health</p><p className={`mt-1 text-sm font-semibold ${healthy ? "text-emerald-300" : "text-amber-300"}`}>{healthy ? "● Healthy" : "● Attention"}</p></div><div title="Prism heuristic score; it is not a benchmark-standard score"><p className="text-[10px] uppercase text-slate-500">Prism heuristic score</p><p className="mt-1 text-2xl font-semibold text-cyan-200">{score ?? "-"}<span className="text-xs text-slate-500"> / 100</span></p><p className="mt-1 text-[9px] text-slate-500">{formatMetric(reliability)} reliability − {formatMetric(tailPenalty)} tail − {formatMetric(errorPenalty)} errors</p></div></div>
        </div>
        <div className="grid grid-cols-2 gap-px bg-slate-800 md:grid-cols-4 xl:grid-cols-8">
            {[
                ["Output throughput", metrics.throughput_tps, "tok/s"], ["Input throughput", metrics.input_throughput_tps, "tok/s"],
                ["TTFT", ttftP95, "ms · P95"], ["Next token latency", itlP95, "ms · ITL P95"], ["TPOT", metrics.tpot_ms, "ms · P50"],
                ["End-to-end P95", percentile(metrics, "request_latency", "p95_ms"), "ms"], ["Success", metrics.success_rate, "%"], ["Errors", metrics.error_rate, "%"],
            ].map(([label, value, unit]) => <div key={label} className="bg-slate-950/95 p-4"><p className="text-[9px] uppercase tracking-wide text-slate-500">{label}</p><p className="mt-1 text-lg font-semibold text-slate-100">{formatMetric(value)} <span className="text-[10px] font-normal text-slate-500">{typeof value === "number" ? unit : ""}</span></p></div>)}
        </div>
    </section>;
}

const chartTooltipStyle = { backgroundColor: "#020617", border: "1px solid #334155", borderRadius: 8, color: "#e2e8f0", fontSize: 11 };
const chartTooltipCursor = { fill: "rgba(34, 211, 238, 0.035)", stroke: "rgba(34, 211, 238, 0.28)", strokeWidth: 1, strokeDasharray: "3 3" };

function primaryBenchmark(benchmarks) {
    return benchmarks.find((item) => item.kind === "guide" && item.metrics) || benchmarks.find((item) => item.metrics);
}

function averageTokens(metrics, direction) {
    const direct = metrics?.token_distributions?.[direction]?.mean;
    if (typeof direct === "number") return direct;
    const total = metrics?.[direction === "input" ? "total_input_tokens" : "total_output_tokens"];
    return typeof total === "number" && metrics.request_count ? total / metrics.request_count : null;
}

function BenchmarkRadar({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    if (!item) return null;
    const metrics = item.metrics;
    const maxThroughput = Math.max(...benchmarks.map((entry) => entry.metrics?.throughput_tps || 0), metrics.throughput_tps || 1);
    const telemetry = item.resources?.gpu_telemetry;
    const utilization = telemetry ? (telemetry.average_utilization_ratio || 0) * 100 : null;
    const data = [
        { dimension: "Throughput", score: Math.round((metrics.throughput_tps || 0) / maxThroughput * 100) },
        { dimension: "Latency", score: Math.round(100 / (1 + (metrics.ttft_ms || 0) / 200)) },
        { dimension: "Reliability", score: Math.round(metrics.success_rate ?? 100) },
        ...(telemetry ? [{ dimension: "Resource efficiency", score: Math.round(Math.min(100, utilization / 0.7)) }] : []),
    ];
    return <section className="rounded-xl border border-slate-800/80 bg-gradient-to-br from-[#090e18] to-cyan-950/10 p-4"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-semibold"><Gauge className="h-4 w-4 text-cyan-300" />Benchmark performance radar</h2>{!telemetry && <span className="rounded-full border border-amber-500/25 bg-amber-500/5 px-2 py-1 text-[9px] text-amber-200">Resource efficiency · N/A</span>}</div><p className="mt-1 text-[10px] text-slate-500">Normalized measured dimensions. {!telemetry ? "This historical run did not persist GPU telemetry, so resource efficiency is excluded rather than scored as zero." : "Resource efficiency uses measured GPU utilization."}</p><div className="mt-2 h-48"><ResponsiveContainer width="100%" height="100%"><RadarChart data={data} outerRadius="66%"><defs><radialGradient id="benchmarkRadarFill"><stop offset="0%" stopColor="#22d3ee" stopOpacity="0.32" /><stop offset="100%" stopColor="#8b5cf6" stopOpacity="0.08" /></radialGradient></defs><PolarGrid stroke="#263449" /><PolarAngleAxis dataKey="dimension" tick={{ fill: "#94a3b8", fontSize: 9 }} /><Radar dataKey="score" stroke="#22d3ee" strokeWidth={2} fill="url(#benchmarkRadarFill)" fillOpacity={1} dot={{ r: 3, fill: "#67e8f9" }} /><RechartsTooltip cursor={false} contentStyle={chartTooltipStyle} /></RadarChart></ResponsiveContainer></div></section>;
}

function TokenDistribution({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    const distributions = item?.metrics?.token_distributions;
    if (!distributions?.input && !distributions?.output) return <section className="rounded-2xl border border-slate-800/80 bg-[#090e18] p-5"><h2 className="flex items-center gap-2 text-sm font-semibold"><Database className="h-4 w-4 text-violet-300" />Request token distribution</h2><p className="mt-8 text-center text-xs text-slate-500">Token-length percentiles were not persisted for this run. Re-open after the evaluation service backfills the inference-perf summary.</p></section>;
    const data = ["p50", "p75", "p90", "p95", "p99"].map((key) => ({ percentile: key.toUpperCase(), input: distributions.input?.[key], output: distributions.output?.[key] }));
    return <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><Database className="h-4 w-4 text-violet-300" />Request token distribution</h2><p className="mt-1 text-[10px] text-slate-500">Measured input and output sequence-length percentiles (not reconstructed request samples).</p><div className="mt-2 h-56"><ResponsiveContainer width="100%" height="100%"><BarChart data={data} margin={{ top: 6, right: 8, left: -12, bottom: 0 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} /><XAxis dataKey="percentile" stroke="#64748b" tick={{ fontSize: 9 }} /><YAxis stroke="#64748b" tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Legend wrapperStyle={{ fontSize: 10 }} /><Bar dataKey="input" name="Input tokens" fill="#38bdf8" radius={[3, 3, 0, 0]} /><Bar dataKey="output" name="Output tokens" fill="#a78bfa" radius={[3, 3, 0, 0]} /></BarChart></ResponsiveContainer></div></section>;
}

function WorkloadSummary({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    if (!item) return null;
    const metrics = item.metrics;
    const values = [
        ["Requests", metrics.request_count], ["Concurrency", item.parallelism],
        ["Avg input", averageTokens(metrics, "input"), "tokens"], ["Avg output", averageTokens(metrics, "output"), "tokens"],
        ["Duration", metrics.benchmark_time_seconds, "seconds"], ["Workload", item.workload],
    ];
    return <section className="rounded-2xl border border-slate-800/80 bg-[#090e18] p-5 shadow-xl"><h2 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-emerald-300" />Workload summary</h2><div className="mt-4 divide-y divide-slate-800/80">{values.map(([label, value, unit]) => <div key={label} className="flex items-center justify-between gap-4 py-3"><span className="text-[10px] uppercase tracking-wide text-slate-500">{label}</span><span className="text-right text-sm font-semibold text-slate-200">{typeof value === "number" ? formatMetric(value) : value || "-"}{typeof value === "number" && unit ? <span className="ml-1 text-[10px] font-normal text-slate-500">{unit}</span> : null}</span></div>)}</div></section>;
}

function ThroughputProfile({ benchmarks }) {
    const data = benchmarks.filter((item) => item.metrics && typeof item.metrics.throughput_tps === "number").map((item) => ({ load: item.parallelism, throughput: item.metrics.throughput_tps, name: item.guide || item.kind })).sort((a, b) => (a.load || 0) - (b.load || 0));
    const loadLevels = new Set(data.map((item) => item.load));
    if (data.length < 2) return <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-cyan-300" />Throughput profile</h2><div className="mt-5 rounded-lg border border-amber-500/20 bg-amber-500/5 p-3 text-[11px] text-slate-400"><p className="font-semibold text-amber-200">Load profile unavailable</p><p className="mt-1 leading-5">At least two measured load levels are required for a throughput profile.</p></div></section>;
    if (loadLevels.size === 1) {
        const load = data[0].load;
        return <section className="rounded-xl border border-slate-800/80 bg-gradient-to-br from-[#090e18] to-cyan-950/10 p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-cyan-300" />Throughput comparison</h2><p className="mt-1 text-[10px] text-slate-500">Same offered load (parallelism {load}); each bar is a different deployment.</p><div className="mt-2 h-44"><ResponsiveContainer width="100%" height="100%"><BarChart data={data} margin={{ top: 6, right: 12, left: -8, bottom: 4 }}><defs><linearGradient id="throughputBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#67e8f9" /><stop offset="100%" stopColor="#0891b2" /></linearGradient></defs><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} /><XAxis dataKey="name" stroke="#64748b" tick={{ fontSize: 9 }} /><YAxis stroke="#64748b" unit=" tok/s" width={62} tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Bar dataKey="throughput" name="Output throughput" fill="url(#throughputBar)" radius={[5, 5, 1, 1]} maxBarSize={52} /></BarChart></ResponsiveContainer></div></section>;
    }
    const deployments = [...new Set(data.map((item) => item.name))];
    const colors = ["#22d3ee", "#f59e0b", "#a78bfa", "#34d399"];
    return <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-cyan-300" />Throughput profile</h2><p className="mt-1 text-[10px] text-slate-500">Output throughput across measured parallelism levels, with one series per deployment.</p><div className="mt-2 h-56"><ResponsiveContainer width="100%" height="100%"><ScatterChart margin={{ top: 6, right: 12, left: -8, bottom: 12 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} /><XAxis type="number" dataKey="load" name="Parallelism" allowDecimals={false} stroke="#64748b" tick={{ fontSize: 9 }} label={{ value: "Parallelism", position: "bottom", fill: "#64748b", fontSize: 9 }} /><YAxis type="number" dataKey="throughput" name="Output throughput" unit=" tok/s" width={62} stroke="#64748b" tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Legend wrapperStyle={{ fontSize: 10 }} />{deployments.map((deployment, index) => <Scatter key={deployment} name={deployment} data={data.filter((item) => item.name === deployment)} fill={colors[index % colors.length]} line />)}</ScatterChart></ResponsiveContainer></div></section>;
}

function LatencyBreakdown({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    if (!item) return null;
    const metrics = item.metrics;
    const endToEnd = metrics.request_latency_ms || 0;
    const queue = Math.max(0, metrics.schedule_delay?.p50_ms || 0);
    const prefill = Math.max(0, (metrics.ttft_ms || 0) - queue);
    const decode = Math.max(0, endToEnd - (metrics.ttft_ms || 0));
    const data = [{ name: "Median request", queue, prefill, decode }];
    return <section className="rounded-xl border border-slate-800/80 bg-gradient-to-br from-[#090e18] to-violet-950/10 p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><Cpu className="h-4 w-4 text-amber-300" />Latency breakdown</h2><p className="mt-1 text-[10px] text-slate-500">Queue + prefill + decode estimate; network time is not instrumented.</p><div className="mt-2 h-44"><ResponsiveContainer width="100%" height="100%"><BarChart data={data} layout="vertical" margin={{ top: 6, right: 12, left: 0, bottom: 0 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" horizontal={false} /><XAxis type="number" stroke="#64748b" unit=" ms" tick={{ fontSize: 9 }} /><YAxis type="category" dataKey="name" stroke="#64748b" width={88} tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Legend wrapperStyle={{ fontSize: 10 }} /><Bar dataKey="queue" name="Queue" stackId="latency" fill="#f59e0b" maxBarSize={30} /><Bar dataKey="prefill" name="Prefill" stackId="latency" fill="#38bdf8" maxBarSize={30} /><Bar dataKey="decode" name="Decode" stackId="latency" fill="#a78bfa" radius={[0, 5, 5, 0]} maxBarSize={30} /></BarChart></ResponsiveContainer></div></section>;
}

function TokenEfficiency({ benchmarks }) {
    const data = benchmarks.map((item) => ({ input: averageTokens(item.metrics, "input"), output: averageTokens(item.metrics, "output"), throughput: item.metrics?.throughput_tps, name: item.name })).filter((item) => typeof item.input === "number" && typeof item.output === "number");
    return <section className="rounded-xl border border-slate-800/80 bg-gradient-to-br from-[#090e18] to-emerald-950/10 p-4"><div className="flex items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-semibold"><TrendingUp className="h-4 w-4 text-emerald-300" />Token generation efficiency</h2>{data.length > 0 && <span className="text-[9px] text-slate-500">{data.length} measured cases</span>}</div>{data.length ? <><p className="mt-1 text-[10px] text-slate-500">One point per benchmark case (baseline + Guide here), not individual requests. Add configurations or load levels to create more points.</p><div className="mt-2 h-44"><ResponsiveContainer width="100%" height="100%"><ScatterChart margin={{ top: 8, right: 16, left: -8, bottom: 8 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" /><XAxis type="number" dataKey="input" name="Avg input" unit=" tokens" stroke="#64748b" tick={{ fontSize: 9 }} /><YAxis type="number" dataKey="output" name="Avg output" unit=" tokens" stroke="#64748b" tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Scatter data={data} fill="#34d399" shape="circle" /></ScatterChart></ResponsiveContainer></div></> : <p className="mt-6 text-center text-xs text-slate-500">Per-case token-length statistics are unavailable.</p>}</section>;
}

function ScalingCharts({ benchmarks }) {
    const data = benchmarks.filter((item) => typeof item.parallelism === "number" && item.metrics).map((item) => ({
        load: item.parallelism, deployment: item.guide, name: item.name, throughput: item.metrics.throughput_tps,
        ttft: percentile(item.metrics, "ttft", "p95_ms") || item.metrics.ttft_ms,
        itl: percentile(item.metrics, "itl", "p95_ms") || item.metrics.itl_ms,
        tpot: percentile(item.metrics, "tpot", "p95_ms") || item.metrics.tpot_ms,
    })).sort((a, b) => a.load - b.load);
    const loadLevels = new Set(data.map((item) => item.load));
    if (!data.length) return null;
    const deployments = [...new Set(data.map((item) => item.deployment))];
    const colors = ["#22d3ee", "#f59e0b", "#a78bfa", "#34d399"];
    const chart = (title, metric, unit) => <div className="border border-slate-800 bg-slate-950/40 p-4"><h3 className="mb-3 text-xs font-semibold text-slate-300">{title}</h3><div className="h-64"><ResponsiveContainer width="100%" height="100%"><ScatterChart><CartesianGrid stroke="#1e293b" /><XAxis type="number" dataKey="load" name="Parallelism" allowDecimals={false} stroke="#64748b" tick={{ fontSize: 10 }} label={{ value: "Configured parallelism (offered load)", position: "bottom", fill: "#64748b", fontSize: 10 }} /><YAxis type="number" dataKey={metric} stroke="#64748b" tick={{ fontSize: 10 }} unit={unit} /><RechartsTooltip cursor={{ strokeDasharray: "3 3" }} contentStyle={{ background: "#0f172a", borderColor: "#334155", color: "#e2e8f0", fontSize: 11 }} /><Legend />{deployments.map((deployment, index) => <Scatter key={deployment} name={deployment} data={data.filter((item) => item.deployment === deployment)} fill={colors[index % colors.length]} line shape="circle" />)}</ScatterChart></ResponsiveContainer></div></div>;
    return <section className="space-y-3"><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-cyan-300" />LLM performance under load</h2><p className="text-[11px] text-slate-500">X is configured parallelism, not measured QPS. Baseline-vLLM and Guide are separate series, so they can have different Y values at the same load.</p>{loadLevels.size < 2 && <div className="flex flex-wrap items-center justify-between gap-3 border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"><span>Only parallelism {data[0].load} was tested. These are valid single-load comparison points, not a saturation curve.</span><span className="text-amber-300">Use “Duplicate for load sweep” and test 2, 4, 8…</span></div>}<div className="grid gap-3 xl:grid-cols-3">{chart("Throughput vs load", "throughput", "")}{chart("TTFT P95 vs load", "ttft", "ms")}{chart("Next-token latency vs load", "itl", "ms")}</div></section>;
}

function LatencyDistribution({ benchmarks }) {
    const [selectedSeries, setSelectedSeries] = useState(["ttft", "itl", "tpot", "endToEnd"]);
    const item = benchmarks.find((entry) => entry.metrics?.latency_distributions);
    if (!item) return null;
    const distributions = item.metrics.latency_distributions;
    const data = ["p50_ms", "p90_ms", "p99_ms"].map((key) => ({ percentile: key.replace("_ms", "").toUpperCase(), ttft: distributions.ttft?.[key], itl: distributions.itl?.[key], tpot: distributions.tpot?.[key], endToEnd: distributions.request_latency?.[key] }));
    const series = [
        ["ttft", "TTFT", "#f59e0b"], ["itl", "Next token (ITL)", "#a78bfa"],
        ["tpot", "TPOT", "#34d399"], ["endToEnd", "End-to-end", "#38bdf8"],
    ];
    const toggle = (key) => setSelectedSeries((current) => current.includes(key) ? (current.length === 1 ? current : current.filter((item) => item !== key)) : [...current, key]);
    return <section className="space-y-2"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-semibold"><Gauge className="h-4 w-4 text-violet-300" />TTFT / TPOT percentiles</h2><div className="flex flex-wrap gap-1">{series.map(([key, label, color]) => <button type="button" key={key} onClick={() => toggle(key)} className={`rounded-md border px-2 py-1 text-[9px] ${selectedSeries.includes(key) ? "border-slate-500 bg-slate-800 text-slate-100" : "border-slate-800 text-slate-600"}`}><span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ backgroundColor: color }} />{label}</button>)}</div></div><div className="h-56 rounded-xl border border-slate-800 bg-slate-950/30 p-3"><ResponsiveContainer width="100%" height="100%"><LineChart data={data} margin={{ top: 6, right: 12, left: -10, bottom: 0 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} /><XAxis dataKey="percentile" stroke="#64748b" tick={{ fontSize: 9 }} /><YAxis stroke="#64748b" unit="ms" tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} />{series.filter(([key]) => selectedSeries.includes(key)).map(([key, label, color]) => <Line key={key} type="monotone" dataKey={key} name={label} stroke={color} strokeWidth={2} dot={{ r: 3 }} activeDot={{ r: 4 }} />)}</LineChart></ResponsiveContainer></div></section>;
}

function BenchmarkObservability({ benchmarks }) {
    const available = benchmarks.filter((item) => item.metrics?.observability?.series?.length);
    const [selectedId, setSelectedId] = useState("");
    const [hitRateView, setHitRateView] = useState("local");
    const item = available.find((entry) => entry.id === selectedId) || available[0];
    const unavailable = benchmarks.find((entry) => entry.metrics?.observability || entry.metrics);
    if (!item) {
        const reason = unavailable?.metrics?.observability?.reason;
        return <section className="overflow-hidden rounded-2xl border border-amber-500/20 bg-gradient-to-br from-[#090e18] to-amber-950/10 p-5"><div className="flex items-start gap-3"><AlertTriangle className="mt-0.5 h-4 w-4 text-amber-300" /><div><h2 className="text-sm font-semibold text-slate-200">Runtime observability unavailable</h2><p className="mt-1 text-xs leading-5 text-slate-500">{reason || "This run predates automatic Prometheus collection. New evaluations enable deployment monitoring before benchmark traffic starts."}</p></div></div></section>;
    }
    const observability = item.metrics.observability;
    const summary = observability.summary || {};
    const started = Date.parse(observability.window?.start || "");
    const data = observability.series.map((point) => ({
        ...point,
        elapsed: Number.isFinite(started) ? Math.max(0, (Date.parse(point.timestamp) - started) / 1000) : point.timestamp,
    }));
    const selectedHitMetric = hitRateView === "external" ? "external_prefix_cache_hit_percent" : "prefix_cache_hit_percent";
    const selectedHitLabel = hitRateView === "external" ? "External-tier hit" : "GPU-local prefix hit";
    const cards = [
        ["Output throughput", summary.output_token_rate_tps?.mean, "tok/s", "text-cyan-200"],
        ["Request rate", summary.request_rate_rps?.mean, "req/s", "text-sky-200"],
        ["KV cache", summary.kv_cache_usage_percent?.mean, "% avg", "text-violet-200"],
        ["Queue pressure", summary.queue_depth?.p99, "req · P99", "text-amber-200"],
        [selectedHitLabel, summary[selectedHitMetric]?.mean, "% avg", "text-emerald-200"],
        ["Failed requests", summary.failed_request_rate_rps?.max, "req/s peak", "text-red-200"],
    ];
    const chart = (title, description, lines, rightDomain) => <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4 shadow-xl"><div><h3 className="text-sm font-semibold text-slate-200">{title}</h3><p className="mt-1 text-[10px] text-slate-500">{description}</p></div><div className="mt-3 h-56"><ResponsiveContainer width="100%" height="100%"><LineChart data={data} margin={{ top: 5, right: 12, left: -8, bottom: 8 }}><defs><linearGradient id={`system-${title.replace(/\W/g, "")}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={lines[0][2]} stopOpacity="0.35" /><stop offset="100%" stopColor={lines[0][2]} stopOpacity="0" /></linearGradient></defs><CartesianGrid stroke="#172033" strokeDasharray="3 3" vertical={false} /><XAxis type="number" dataKey="elapsed" stroke="#64748b" tick={{ fontSize: 9 }} unit="s" domain={["dataMin", "dataMax"]} /><YAxis yAxisId="left" stroke="#64748b" tick={{ fontSize: 9 }} width={54} /><YAxis yAxisId="right" orientation="right" stroke="#64748b" tick={{ fontSize: 9 }} width={46} domain={rightDomain} /><RechartsTooltip cursor={{ stroke: "#475569", strokeDasharray: "3 3" }} contentStyle={chartTooltipStyle} labelFormatter={(value) => `${formatMetric(value)} seconds`} /><Legend wrapperStyle={{ fontSize: 10 }} />{lines.map(([key, label, color, axis = "left"]) => <Line key={key} yAxisId={axis} type="monotone" dataKey={key} name={label} stroke={color} strokeWidth={2} dot={false} connectNulls activeDot={{ r: 4 }} />)}</LineChart></ResponsiveContainer></div></section>;
    return <section className="space-y-4"><div className="flex flex-wrap items-end justify-between gap-3"><div><h2 className="flex items-center gap-2 text-sm font-semibold"><Activity className="h-4 w-4 text-emerald-300" />Benchmark runtime observability</h2><p className="mt-1 text-[11px] text-slate-500">Prometheus samples restricted to the benchmark traffic window · {observability.step_seconds || 5}s resolution · {data.length} samples</p></div><div className="flex flex-wrap items-center gap-2"><div className="flex rounded-lg border border-slate-700 bg-slate-950 p-0.5" aria-label="Cache hit rate view">{[["local", "GPU-local hit"], ["external", "External-tier hit"]].map(([value, label]) => <button key={value} type="button" onClick={() => setHitRateView(value)} className={`rounded-md px-2.5 py-1.5 text-[10px] font-semibold transition ${hitRateView === value ? "bg-emerald-600 text-white" : "text-slate-400 hover:text-slate-200"}`}>{label}</button>)}</div>{available.length > 1 && <select value={item.id} onChange={(event) => setSelectedId(event.target.value)} className="h-9 rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs text-slate-200">{available.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select>}</div></div><div className="grid gap-px overflow-hidden rounded-xl border border-slate-800 bg-slate-800 sm:grid-cols-2 xl:grid-cols-6">{cards.map(([label, value, unit, color]) => <div key={label} className="bg-gradient-to-br from-slate-950 to-[#0b1220] p-4"><p className="text-[9px] uppercase tracking-wide text-slate-500">{label}</p><p className={`mt-2 text-xl font-semibold ${color}`}>{formatMetric(value)} <span className="text-[9px] font-normal text-slate-500">{typeof value === "number" ? unit : ""}</span></p></div>)}</div><div className="grid gap-4 2xl:grid-cols-2">{chart("Traffic and saturation", "Throughput growth is useful only when queue depth remains controlled.", [["output_token_rate_tps", "Output tokens/s", "#22d3ee"], ["request_rate_rps", "Requests/s", "#38bdf8"], ["queue_depth", "Queue depth", "#f59e0b", "right"]])}{chart("Cache and concurrency", "Select GPU-local prefix reuse or external lower-tier reuse above; these rates are not summed because their query populations may differ.", [["kv_cache_usage_percent", "KV cache usage %", "#a78bfa"], [selectedHitMetric, selectedHitLabel, "#34d399"], ["running_requests", "Running requests", "#f59e0b", "right"]], [0, "auto"])}</div></section>;
}

function SystemIntelligence({ benchmarks }) {
    const snapshots = benchmarks.map((item) => item.metrics?.system_intelligence).filter(Boolean);
    const resources = benchmarks.map((item) => ({ name: item.guide, snapshot: item.resources })).filter((item) => item.snapshot);
    if (!snapshots.length && !resources.length) snapshots.push({
        status: "unavailable",
        reason: "This historical run has no persisted resource snapshot. New runs capture Kubernetes capacity, pod allocation, and direct xpumd telemetry before deployment cleanup.",
    });
    return <section className="space-y-3"><div><h2 className="flex items-center gap-2 text-sm font-semibold"><Network className="h-4 w-4 text-emerald-300" />llm-d system intelligence</h2><p className="mt-1 text-[11px] text-slate-500">Capacity and allocation come directly from Kubernetes. Live device values come directly from xpumd when installed; Prometheus is not required. KV-cache usage and queue depth still require runtime metrics.</p></div>{resources.length > 0 && <div className="grid gap-3 lg:grid-cols-2">{resources.map(({ name, snapshot }) => { const telemetry = snapshot.gpu_telemetry; return <article key={name} className="border border-slate-800 bg-slate-950/40 p-4"><div className="flex items-center justify-between"><h3 className="text-xs font-semibold">{name} resources</h3><span className="text-[9px] text-slate-600">Kubernetes API{telemetry ? " + xpumd" : ""}</span></div><div className="mt-4 grid grid-cols-3 gap-3"><div><p className="text-[9px] uppercase text-slate-500">Requested GPUs</p><p className="mt-1 text-lg text-slate-200">{snapshot.requested_gpus}</p></div><div><p className="text-[9px] uppercase text-slate-500">Cluster GPUs</p><p className="mt-1 text-lg text-slate-200">{snapshot.allocatable_gpus}</p></div><div><p className="text-[9px] uppercase text-slate-500">Pods found</p><p className="mt-1 text-lg text-slate-200">{snapshot.pods?.length || 0}</p></div>{telemetry && <><div><p className="text-[9px] uppercase text-slate-500">GPU utilization</p><p className="mt-1 text-lg text-emerald-300">{((telemetry.average_utilization_ratio || 0) * 100).toFixed(1)}%</p></div><div><p className="text-[9px] uppercase text-slate-500">Peak GPU</p><p className="mt-1 text-lg text-slate-200">{((telemetry.maximum_utilization_ratio || 0) * 100).toFixed(1)}%</p></div><div><p className="text-[9px] uppercase text-slate-500">Devices sampled</p><p className="mt-1 text-lg text-slate-200">{telemetry.device_count}</p></div></>}</div><div className="mt-3 space-y-1">{(snapshot.pods || []).slice(0, 6).map((pod) => <div key={pod.name} className="flex justify-between text-[10px]"><span className="truncate text-slate-400">{pod.name}</span><span className="ml-2 text-slate-600">{pod.phase}</span></div>)}</div>{!snapshot.utilization_available && <p className="mt-3 border-t border-slate-800 pt-2 text-[9px] text-slate-600">No device exporter was reachable; Kubernetes reports allocation, not GPU utilization.</p>}{telemetry && <p className="mt-3 border-t border-slate-800 pt-2 text-[9px] text-slate-600">Live cluster-device snapshot; not benchmark-window attribution.</p>}</article>; })}</div>}{snapshots.length > 0 && <pre className="overflow-auto border border-slate-800 bg-slate-950/40 p-4 text-xs text-slate-300">{JSON.stringify(snapshots, null, 2)}</pre>}</section>;
}

function FrontierStar({ cx, cy, fill = "#facc15" }) {
    const points = Array.from({ length: 10 }, (_, index) => {
        const angle = -Math.PI / 2 + index * Math.PI / 5;
        const radius = index % 2 === 0 ? 10 : 4.5;
        return `${cx + Math.cos(angle) * radius},${cy + Math.sin(angle) * radius}`;
    }).join(" ");
    return <g><circle cx={cx} cy={cy} r="14" fill={fill} opacity="0.14" /><polygon points={points} fill={fill} stroke="#fff7ae" strokeWidth="1.25" /></g>;
}

function PrismAdvisor({ benchmarks, report }) {
    const item = benchmarks.find((entry) => entry.metrics);
    if (!item) return null;
    const metrics = item.metrics;
    const ttftP95 = percentile(metrics, "ttft", "p95_ms");
    const comparisons = report?.comparisons || [];
    const bestGain = Math.max(...comparisons.map((row) => row.delta_percent?.throughput_tps).filter((value) => typeof value === "number"), 0);
    let insight = "Run additional load points to identify the throughput saturation knee and establish an SLO envelope.";
    let action = "Add benchmark workloads at parallelism 2, 4, 8 and 16.";
    if ((metrics.error_rate || 0) >= 1) { insight = `Request error rate is ${formatMetric(metrics.error_rate)}%, indicating reliability degradation under the tested load.`; action = "Inspect failed requests and reduce concurrency before tuning throughput."; }
    else if (typeof ttftP95 === "number" && typeof metrics.ttft_ms === "number" && ttftP95 > metrics.ttft_ms * 2) { insight = `TTFT tail latency is ${formatMetric(ttftP95)} ms, more than twice the median ${formatMetric(metrics.ttft_ms)} ms.`; action = "Inspect queue depth and EPP routing balance; then test cache-aware routing."; }
    else if (bestGain > 0) { insight = `The best Guide improves output throughput by ${formatMetric(bestGain)}% over its baseline.`; action = "Promote the frontier configuration after validating tail-latency SLOs at higher load."; }
    return <section className="border border-violet-500/30 bg-gradient-to-r from-violet-950/30 to-cyan-950/20 p-5"><div className="flex items-start gap-3"><Sparkles className="mt-0.5 h-5 w-5 text-violet-300" /><div className="min-w-0 flex-1"><p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-violet-300">Prism optimization insight</p><p className="mt-3 text-sm text-slate-200">{insight}</p><p className="mt-3 text-xs text-slate-500"><span className="text-slate-300">Recommended next action:</span> {action}</p><details className="mt-3 text-[10px] text-slate-500"><summary className="cursor-pointer text-violet-300">How was this generated?</summary><p className="mt-2 leading-5">Deterministic rules, not an LLM: error rate ≥ 1%; otherwise TTFT P95 &gt; 2× median; otherwise positive Guide throughput delta; otherwise request a multi-load sweep. Evidence comes only from the inference-perf lifecycle summary and linked baseline comparison.</p></details></div></div></section>;
}

function FrontierTooltip({ active, payload }) {
    if (!active || !payload?.length) return null;
    const point = payload[0].payload;
    return <div className="border border-slate-700 bg-slate-900 p-2 text-xs">
        <p className="text-slate-200">{point.name}</p>
        {point.onFrontier && <p className="text-amber-300">On optimal frontier</p>}
        <p className="mt-1 text-slate-400">{point.xLabel} {formatMetric(point.vx)} ms</p>
        <p className="text-slate-400">Throughput {formatMetric(point.vy)} tok/s</p>
    </div>;
}

const FRONTIER_X_OPTIONS = [
    { key: "ttft_ms", label: "TTFT" },
    { key: "tpot_ms", label: "TPOT" },
];

function FrontierChart({ benchmarks }) {
    const [xMetric, setXMetric] = useState("ttft_ms");
    const xLabel = FRONTIER_X_OPTIONS.find((option) => option.key === xMetric)?.label || "TTFT";
    const points = benchmarks
        .filter((item) => item.metrics && typeof item.metrics[xMetric] === "number" && typeof item.metrics.throughput_tps === "number")
        .map((item) => ({ vx: item.metrics[xMetric], vy: item.metrics.throughput_tps, name: item.name || item.model || item.id, guide: item.guide, id: item.id, xLabel }));
    if (points.length < 2) return null;
    const frontier = getParetoFrontier(points, true, true);
    const frontierIds = new Set(frontier.map((point) => point.id));
    const base = points.filter((point) => !frontierIds.has(point.id));
    const frontierPoints = frontier.map((point) => ({ ...point, onFrontier: true }));
    return <section className="space-y-3 rounded-2xl border border-slate-800/80 bg-[#090e18] p-5 shadow-xl">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><TrendingUp className="h-4 w-4 text-cyan-300" />Performance frontier</h2>
            <div className="flex items-center gap-1">
                {FRONTIER_X_OPTIONS.map((option) => <button key={option.key} onClick={() => setXMetric(option.key)} className={`border px-2 py-1 text-[10px] uppercase ${xMetric === option.key ? "border-cyan-500/50 bg-cyan-500/10 text-cyan-200" : "border-slate-700 text-slate-400 hover:border-slate-500"}`}>{option.label}</button>)}
            </div>
        </div>
        <p className="text-[11px] text-slate-500">Lower {xLabel} and higher throughput is better. {points.length < 3 ? "The current two points compare baseline-vLLM with the Guide; add more configurations for a meaningful Pareto frontier." : "Points marked ★ sit on the optimal frontier — no other measured configuration is faster and higher-throughput at the same time."}</p>
        <div className="h-64 rounded-xl border border-slate-800/70 bg-[#070b13] p-3">
            <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 10, right: 24, bottom: 28, left: 8 }}>
                    <CartesianGrid stroke="#172033" strokeDasharray="3 3" />
                    <XAxis type="number" dataKey="vx" name={xLabel} unit=" ms" stroke="#64748b" tick={{ fontSize: 11, fill: "#94a3b8" }} label={{ value: `${xLabel} (ms) — lower is better`, position: "bottom", fill: "#64748b", fontSize: 11 }} />
                    <YAxis type="number" dataKey="vy" name="Throughput" unit=" tok/s" stroke="#64748b" tick={{ fontSize: 11, fill: "#94a3b8" }} width={70} label={{ value: "Throughput (tok/s)", angle: -90, position: "insideLeft", fill: "#64748b", fontSize: 11 }} />
                    <RechartsTooltip content={<FrontierTooltip />} cursor={{ strokeDasharray: "3 3", stroke: "#475569" }} />
                    <Scatter data={base} fill="#38bdf8" />
                    <Scatter data={frontierPoints} fill="#facc15" shape={<FrontierStar />} line={{ stroke: "#facc15", strokeWidth: 1.5 }} />
                </ScatterChart>
            </ResponsiveContainer>
        </div>
    </section>;
}

function MatrixStatisticsPanel({ statistics }) {
    if (!statistics) return null;
    const ratioLabels = { throughput_tps: "Output throughput", ttft_ms: "TTFT", tpot_ms: "TPOT", request_latency_ms: "End-to-end" };
    const formatRatio = (value) => typeof value === "number" ? `${value >= 1 ? "+" : ""}${((value - 1) * 100).toFixed(1)}%` : "-";
    const ratioTone = (value, betterHigher) => {
        if (typeof value !== "number") return "text-slate-400";
        const improved = betterHigher ? value > 1 : value < 1;
        return improved ? "text-emerald-300" : value === 1 ? "text-slate-400" : "text-red-300";
    };
    return <details className="mt-2 rounded-lg border border-cyan-500/20 bg-cyan-500/5 p-3 text-[11px]">
        <summary className="cursor-pointer text-cyan-200">ISL × OSL × concurrency matrix — {statistics.case_count} matched case{statistics.case_count === 1 ? "" : "s"} (Guide ÷ baseline)</summary>
        <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-5">
            {Object.entries(ratioLabels).map(([key, label]) => <div key={key}>
                <p className="text-[9px] uppercase text-slate-500">{label} geo-mean</p>
                <p className={`mt-0.5 text-sm ${ratioTone(statistics.geometric_mean_ratio?.[key], key === "throughput_tps")}`}>{formatRatio(statistics.geometric_mean_ratio?.[key])}</p>
                <p className="text-[9px] text-slate-600">p99 {formatRatio(statistics.geometric_mean_ratio_p99?.[key])}</p>
            </div>)}
            <div>
                <p className="text-[9px] uppercase text-slate-500">Suite-normalized throughput</p>
                <p className={`mt-0.5 text-sm ${ratioTone(statistics.suite_normalized_throughput_ratio, true)}`}>{formatRatio(statistics.suite_normalized_throughput_ratio)}</p>
                <p className="text-[9px] text-slate-600">total output tokens ÷ total duration</p>
            </div>
        </div>
        <div className="mt-3 overflow-auto">
            <table className="w-full min-w-[560px] border-collapse text-[10px]">
                <thead><tr className="border-b border-slate-800 text-left uppercase text-slate-500">
                    <th className="p-1.5 font-medium">ISL</th><th className="p-1.5 font-medium">OSL</th><th className="p-1.5 font-medium">Concurrency</th>
                    {Object.values(ratioLabels).map((label) => <th key={label} className="p-1.5 font-medium">{label}</th>)}
                </tr></thead>
                <tbody>
                    {(statistics.rows || []).map((row, index) => <tr key={index} className="border-b border-slate-900/60 last:border-0">
                        <td className="p-1.5 text-slate-300">{row.isl}</td><td className="p-1.5 text-slate-300">{row.osl}</td><td className="p-1.5 text-slate-300">{row.concurrency}</td>
                        {Object.keys(ratioLabels).map((key) => <td key={key} className={ratioTone(row.ratio?.[key], key === "throughput_tps")}>{formatRatio(row.ratio?.[key])}</td>)}
                    </tr>)}
                </tbody>
            </table>
        </div>
    </details>;
}

function comparisonConfigurationLabel(facts, fallback) {
    if (!facts || !Object.keys(facts).length) return fallback || "Unknown configuration";
    const model = String(facts.model || "").split("/").pop();
    const variant = facts.guide_variant === "base" ? "VRAM-only" : facts.guide_variant?.includes("cpu") ? "VRAM + CPU RAM" : null;
    const topology = [facts.replicas ? `${facts.replicas} replica${facts.replicas === 1 ? "" : "s"}` : null, facts.tensor_parallel_size ? `TP ${facts.tensor_parallel_size}` : null].filter(Boolean).join(" · ");
    return [variant || facts.guide || fallback, model, topology].filter(Boolean).join(" · ");
}

function RateStageStatisticsPanel({ statistics, guideLabel, baselineLabel }) {
    if (!statistics) return null;
    const ratioLabels = { throughput_tps: "Output throughput", ttft_ms: "TTFT", request_latency_ms: "End-to-end" };
    const formatRatio = (value) => typeof value === "number" ? `${value >= 1 ? "+" : ""}${((value - 1) * 100).toFixed(1)}%` : "-";
    const ratioTone = (value, betterHigher) => {
        if (typeof value !== "number") return "text-slate-400";
        const improved = betterHigher ? value > 1 : value < 1;
        return improved ? "text-emerald-300" : value === 1 ? "text-slate-400" : "text-red-300";
    };
    return <details className="mt-2 rounded-lg border border-violet-500/20 bg-violet-500/5 p-3 text-[11px]">
        <summary className="cursor-pointer text-violet-200">Shared-prefix rate ramp — {statistics.stage_count} matched stage{statistics.stage_count === 1 ? "" : "s"}: {guideLabel} compared with {baselineLabel}</summary>
        <p className="mt-2 text-[10px] leading-4 text-slate-500">Each target rate contains two rows. Parenthesized values on the optimized row are the change versus the baseline at the same rate.</p>
        <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-5">
            {Object.entries(ratioLabels).map(([key, label]) => <div key={key}>
                <p className="text-[9px] uppercase text-slate-500">{label} geo-mean</p>
                <p className={`mt-0.5 text-sm ${ratioTone(statistics.geometric_mean_ratio?.[key], key === "throughput_tps")}`}>{formatRatio(statistics.geometric_mean_ratio?.[key])}</p>
                <p className="text-[9px] text-slate-600">p90 {formatRatio(statistics.geometric_mean_ratio_p90?.[key])} · p99 {formatRatio(statistics.geometric_mean_ratio_p99?.[key])}</p>
            </div>)}
            <div>
                <p className="text-[9px] uppercase text-slate-500">Suite-normalized throughput</p>
                <p className={`mt-0.5 text-sm ${ratioTone(statistics.suite_normalized_throughput_ratio, true)}`}>{formatRatio(statistics.suite_normalized_throughput_ratio)}</p>
                <p className="text-[9px] text-slate-600">total output tokens ÷ total duration</p>
            </div>
        </div>
        <div className="mt-3 overflow-auto">
            <table className="w-full min-w-[880px] border-collapse text-[10px]">
                <thead><tr className="border-b border-slate-800 text-left uppercase text-slate-500">
                    <th className="p-1.5 font-medium">Target rate</th><th className="p-1.5 font-medium">Configuration</th>
                    <th className="p-1.5 font-medium">Mean TTFT</th><th className="p-1.5 font-medium">P90 TTFT</th>
                    <th className="p-1.5 font-medium">Mean E2E</th><th className="p-1.5 font-medium">P90 E2E</th>
                    <th className="p-1.5 font-medium">Throughput</th>
                </tr></thead>
                <tbody>
                    {(statistics.rows || []).flatMap((row, index) => {
                        const metricCell = (value, unit, ratio, betterHigher) => <td className="p-1.5"><span className="text-slate-200">{formatMetric(value)} {typeof value === "number" ? unit : ""}</span>{typeof ratio === "number" && <span className={`ml-1 ${ratioTone(ratio, betterHigher)}`}>({formatRatio(ratio)})</span>}</td>;
                        return [
                            <tr key={`${index}-baseline`} className="border-b border-slate-900/40 bg-slate-950/30">
                                <td rowSpan={2} className="p-1.5 align-middle font-mono font-semibold text-cyan-200">{formatMetric(row.rate)} QPS</td>
                                <td className="p-1.5 font-semibold text-slate-300">{baselineLabel}</td>
                                {metricCell(row.baseline?.ttft_ms, "ms")}{metricCell(row.baseline_p90?.ttft_ms, "ms")}
                                {metricCell(row.baseline?.request_latency_ms, "ms")}{metricCell(row.baseline_p90?.request_latency_ms, "ms")}
                                {metricCell(row.baseline?.throughput_tps, "tok/s")}
                            </tr>,
                            <tr key={`${index}-guide`} className="border-b border-slate-800/80">
                                <td className="p-1.5 font-semibold text-emerald-300">{guideLabel}</td>
                                {metricCell(row.guide?.ttft_ms, "ms", row.ratio?.ttft_ms, false)}{metricCell(row.guide_p90?.ttft_ms, "ms", row.ratio_p90?.ttft_ms, false)}
                                {metricCell(row.guide?.request_latency_ms, "ms", row.ratio?.request_latency_ms, false)}{metricCell(row.guide_p90?.request_latency_ms, "ms", row.ratio_p90?.request_latency_ms, false)}
                                {metricCell(row.guide?.throughput_tps, "tok/s", row.ratio?.throughput_tps, true)}
                            </tr>,
                        ];
                    })}
                </tbody>
            </table>
        </div>
    </details>;
}

function ComparisonTable({ report }) {
    const comparisons = report?.comparisons || [];
    if (!comparisons.length) return null;
    return <section className="space-y-3">
        <div><h2 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-emerald-300" />Baseline comparison</h2><p className="mt-1 text-[11px] text-slate-500">Each Guide is compared with its explicitly selected baseline using the same model, decode topology and benchmark profile. Direct vLLM bypasses Router; Router-neutral keeps EPP/Envoy with a random endpoint picker; optimized-baseline enables the official prefix-cache/load-aware profile. Delta is (Guide − baseline) / baseline.</p></div>
        <div className="overflow-auto border border-slate-800 bg-slate-950/40">
            <table className="w-full min-w-[720px] border-collapse text-xs">
                <thead>
                    <tr className="border-b border-slate-800 text-left text-[10px] uppercase text-slate-500">
                        <th className="p-3 font-medium">Guide</th>
                        {METRIC_FIELDS.filter((field) => field.key !== "benchmark_time_seconds").map((field) => <th key={field.key} className="p-3 font-medium">{field.label} <span className="text-slate-600">({field.unit})</span></th>)}
                    </tr>
                </thead>
                <tbody>
                    {comparisons.map((row) => <tr key={row.guide_case_id} className="border-b border-slate-900 last:border-0">
                        <td className="p-3 align-top">
                            <p className="text-slate-200">{comparisonConfigurationLabel(row.guide_configuration, row.guide)}</p>
                            {row.baseline_type && <p className="mt-0.5 text-[10px] text-emerald-300">vs {comparisonConfigurationLabel(row.baseline_configuration, comparisonName(row.baseline_type))}</p>}
                            {row.scenario_name && <p className="mt-1 text-[10px] font-semibold text-cyan-300">{row.scenario_name}</p>}
                            {row.sla?.met != null && <p className={`mt-1 text-[10px] font-semibold ${row.sla.met ? "text-emerald-300" : "text-red-300"}`}>SLA {row.sla.met ? "passed" : "not met"}</p>}
                            <p className="mt-0.5 font-mono text-[10px] text-slate-500">{row.workload_id}</p>
                        </td>
                        {METRIC_FIELDS.filter((field) => field.key !== "benchmark_time_seconds").map((field) => {
                            const guideValue = row.guide_metrics?.[field.key];
                            const baselineValue = row.baseline_metrics?.[field.key];
                            const delta = row.delta_percent?.[field.key];
                            return <td key={field.key} className="p-3 align-top">
                                <p className="text-slate-200">{formatMetric(guideValue)}</p>
                                <p className="mt-0.5 text-[10px] text-slate-500">base {formatMetric(baselineValue)}</p>
                                {typeof delta === "number" && <p className={`mt-0.5 text-[10px] ${deltaTone(delta, field.betterHigher)}`}>{delta > 0 ? "+" : ""}{delta}%</p>}
                            </td>;
                        })}
                    </tr>)}
                    {comparisons.filter((row) => row.matrix_statistics).map((row) => <tr key={`${row.guide_case_id}-matrix`} className="border-b border-slate-900 last:border-0">
                        <td colSpan={METRIC_FIELDS.filter((field) => field.key !== "benchmark_time_seconds").length + 1} className="p-3 pt-0">
                            <MatrixStatisticsPanel statistics={row.matrix_statistics} />
                        </td>
                    </tr>)}
                    {comparisons.filter((row) => row.rate_stage_statistics).map((row) => <tr key={`${row.guide_case_id}-rate-stage`} className="border-b border-slate-900 last:border-0">
                        <td colSpan={METRIC_FIELDS.filter((field) => field.key !== "benchmark_time_seconds").length + 1} className="p-3 pt-0">
                            <RateStageStatisticsPanel statistics={row.rate_stage_statistics} guideLabel={comparisonConfigurationLabel(row.guide_configuration, row.guide)} baselineLabel={comparisonConfigurationLabel(row.baseline_configuration, comparisonName(row.baseline_type))} />
                        </td>
                    </tr>)}
                </tbody>
            </table>
        </div>
    </section>;
}

function topologyLabel(configuration) {
    if (!configuration) return "configuration";
    if (configuration.prefill_replicas != null) {
        return `${configuration.prefill_replicas}P${configuration.decode_replicas}D · P-TP${configuration.prefill_tensor_parallel_size} · D-TP${configuration.decode_tensor_parallel_size}`;
    }
    return `Aggregate-${configuration.decode_replicas || configuration.replicas || 1} · TP${configuration.decode_tensor_parallel_size || configuration.tensor_parallel_size || 1}`;
}

function TopologyComparisonPanel({ report }) {
    const comparisons = report?.topology_comparisons || [];
    if (!comparisons.length) return null;
    const fields = [
        ["throughput_tps", "Output throughput", true],
        ["ttft_ms", "TTFT", false],
        ["tpot_ms", "TPOT", false],
        ["request_latency_ms", "End-to-end", false],
    ];
    const formatRatio = (value) => typeof value === "number" ? `${value >= 1 ? "+" : ""}${((value - 1) * 100).toFixed(1)}%` : "-";
    return <section className="space-y-3">
        <div><h2 className="flex items-center gap-2 text-sm font-semibold"><Boxes className="h-4 w-4 text-violet-300" />Configuration topology comparisons</h2><p className="mt-1 text-[11px] text-slate-500">Every selected configuration is compared pairwise inside this Evaluation. Ratios are left configuration ÷ right configuration; expand a row for the full ISL/OSL/concurrency matrix.</p></div>
        <div className="space-y-2">
            {comparisons.map((row) => <article key={`${row.left_case_id}-${row.right_case_id}`} className="border border-slate-800 bg-slate-950/40 p-3">
                <div className="grid gap-3 md:grid-cols-[minmax(170px,1fr)_auto_minmax(170px,1fr)_repeat(4,minmax(90px,auto))] md:items-center">
                    <span className="text-xs text-cyan-200">{topologyLabel(row.left)}</span><span className="text-[10px] text-slate-600">÷</span><span className="text-xs text-slate-300">{topologyLabel(row.right)}</span>
                    {fields.map(([key, label, betterHigher]) => { const value = row.ratio?.[key]; const improved = typeof value === "number" && (betterHigher ? value > 1 : value < 1); return <div key={key}><p className="text-[9px] uppercase text-slate-600">{label}</p><p className={`text-xs ${typeof value !== "number" ? "text-slate-500" : improved ? "text-emerald-300" : value === 1 ? "text-slate-300" : "text-red-300"}`}>{formatRatio(value)}</p></div>; })}
                </div>
                <MatrixStatisticsPanel statistics={row.matrix_statistics} />
                <RateStageStatisticsPanel statistics={row.rate_stage_statistics} />
            </article>)}
        </div>
    </section>;
}


function PerformanceRanking({ benchmarks }) {
    const data = benchmarks.filter((item) => typeof item.metrics?.throughput_tps === "number").map((item) => ({ name: `${item.guide || item.kind}${item.parallelism ? ` · load ${item.parallelism}` : ""}`, throughput: item.metrics.throughput_tps })).sort((a, b) => b.throughput - a.throughput);
    if (!data.length) return null;
    return <section className="rounded-xl border border-slate-800/80 bg-gradient-to-br from-[#090e18] to-cyan-950/10 p-4"><h2 className="flex items-center gap-2 text-sm font-semibold"><TrendingUp className="h-4 w-4 text-cyan-300" />Performance ranking</h2><p className="mt-1 text-[10px] text-slate-500">Measured output throughput, highest first.</p><div className="mt-2 h-44"><ResponsiveContainer width="100%" height="100%"><BarChart data={data} layout="vertical" margin={{ top: 6, right: 12, left: 14, bottom: 0 }}><defs><linearGradient id="rankingBar" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stopColor="#0891b2" /><stop offset="100%" stopColor="#67e8f9" /></linearGradient></defs><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" horizontal={false} /><XAxis type="number" stroke="#64748b" unit=" tok/s" tick={{ fontSize: 9 }} /><YAxis type="category" dataKey="name" stroke="#64748b" width={110} tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Bar dataKey="throughput" name="Output throughput" fill="url(#rankingBar)" radius={[1, 5, 5, 1]} maxBarSize={28} /></BarChart></ResponsiveContainer></div></section>;
}

function ComparisonEmptyState({ benchmarks }) {
    if (benchmarks.length > 1) return null;
    return <div className="rounded-2xl border border-amber-500/20 bg-amber-500/5 p-5"><p className="text-sm font-semibold text-amber-200">Comparison is incomplete</p><p className="mt-2 text-xs leading-5 text-slate-400">Only {benchmarks.length} case has benchmark metrics. Queued or failed cases are not ranked, and baseline-versus-Guide deltas appear only after both linked cases succeed.</p></div>;
}

function RequestPathSummary({ benchmarks }) {
    if (!benchmarks.length) return null;
    return <section className="rounded-xl border border-slate-800 bg-[#090e18] p-4">
        <h2 className="flex items-center gap-2 text-sm font-semibold"><Network className="h-4 w-4 text-cyan-300" />Benchmark request path</h2>
        <div className="mt-3 grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {benchmarks.map((item) => <div key={item.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <div className="flex items-center justify-between gap-2"><span className="truncate text-xs text-slate-200">{item.guide || item.name}</span><span className={`rounded border px-2 py-0.5 text-[9px] ${item.endpointKind === "routed" ? "border-cyan-500/30 bg-cyan-500/10 text-cyan-200" : "border-amber-500/30 bg-amber-500/10 text-amber-200"}`}>{item.endpointKind === "routed" ? "EPP / Envoy routed" : "Direct model server"}</span></div>
                <p className="mt-2 text-[10px] text-slate-500">{item.endpointKind === "routed" ? "Benchmark traffic enters through the llm-d Router." : "Benchmark traffic bypasses Router and targets vLLM directly."}</p>
            </div>)}
        </div>
    </section>;
}

function DeploymentTopology({ cases, benchmarks }) {
    const active = cases.filter((item) => item.endpoint || item.namespace || item.resource_snapshot?.pods?.length);
    const display = active.length ? active : benchmarks.map((item) => ({ id: item.id, guide: item.guide, status: "benchmark result", resource_snapshot: item.resources }));
    return <section className="rounded-2xl border border-slate-800/80 bg-[#090e18] p-5 shadow-xl"><div><h2 className="flex items-center gap-2 text-sm font-semibold"><Boxes className="h-4 w-4 text-cyan-300" />Deployment topology</h2><p className="mt-1 text-[10px] text-slate-500">Logical request path reconstructed from deployment cases and persisted Kubernetes pod snapshots.</p></div><div className="mt-5 flex flex-col items-center"><div className="rounded-xl border border-cyan-500/40 bg-cyan-500/10 px-6 py-3 text-center"><Network className="mx-auto h-5 w-5 text-cyan-300" /><p className="mt-1 text-xs font-semibold">Router / service endpoint</p></div><div className="h-8 w-px bg-slate-700" /><div className="w-full border-t border-slate-700" /><div className="grid w-full gap-3 pt-4 md:grid-cols-2 xl:grid-cols-3">{display.length ? display.map((item) => { const snapshot = item.resource_snapshot; const pods = snapshot?.pods || []; return <article key={`${item.deploymentRunId || "result"}:${item.id}`} className="rounded-xl border border-slate-800 bg-slate-950/70 p-4"><div className="flex items-center justify-between gap-2"><b className="truncate text-xs">{item.guide || item.id}</b><span className={`rounded-full border px-2 py-0.5 text-[9px] ${evaluationStatusTone(item.status)}`}>{item.status}</span></div><p className="mt-2 break-all font-mono text-[9px] text-slate-500">{item.endpoint || snapshot?.namespace || item.namespace || "No live endpoint"}</p><div className="mt-3 grid grid-cols-2 gap-2 text-[10px]"><span className="rounded border border-slate-800 p-2 text-slate-400">Replicas / pods <b className="float-right text-slate-200">{pods.filter((pod) => pod.containers?.some((container) => container.name === "modelserver")).length || pods.length || "-"}</b></span><span className="rounded border border-slate-800 p-2 text-slate-400">GPUs <b className="float-right text-slate-200">{snapshot?.requested_gpus ?? "-"}</b></span></div>{pods.map((pod) => <div key={pod.name} className="mt-2 flex items-center justify-between gap-2 rounded border border-slate-800 px-2 py-1.5 text-[9px]"><span className="truncate text-slate-400">{pod.name}</span><span className={pod.phase === "Running" ? "text-emerald-300" : "text-amber-300"}>{pod.phase}</span></div>)}</article>; }) : <p className="col-span-full py-8 text-center text-xs text-slate-500">No deployment topology was persisted.</p>}</div></div></section>;
}

function ResourceDiagnosis({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    const telemetry = item?.resources?.gpu_telemetry;
    const runtime = item?.metrics?.observability?.summary || {};
    if (!item) return null;
    const devices = telemetry?.devices || [];
    const peakMemory = Math.max(...devices.map((device) => device.memory_utilization_ratio || 0), 0) * 100;
    const gpu = (telemetry?.maximum_utilization_ratio || 0) * 100;
    const kvCache = runtime.kv_cache_usage_percent?.p99;
    const queue = runtime.queue_depth?.p99;
    const findings = [
        telemetry ? { label: gpu > 90 ? "GPU compute near saturation" : "GPU compute headroom detected", warn: gpu > 90, value: `${formatMetric(gpu)}% peak` } : { label: "GPU utilization sample unavailable", warn: true },
        devices.length ? { label: peakMemory > 90 ? "Memory pressure detected" : "Device memory headroom available", warn: peakMemory > 90, value: `${formatMetric(peakMemory)}% peak` } : { label: "Memory telemetry unavailable", warn: true },
        typeof kvCache === "number" || typeof queue === "number"
            ? { label: (queue || 0) > 0 ? "Runtime queue pressure observed" : "Runtime queue remained clear", warn: (queue || 0) > 0, value: `KV P99 ${formatMetric(kvCache)}% · queue P99 ${formatMetric(queue)}` }
            : { label: "KV-cache and queue telemetry not captured", warn: true, value: "runtime metrics required" },
    ];
    return <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-semibold"><BrainCircuit className="h-4 w-4 text-violet-300" />Resource evidence</h2><span className="text-[9px] text-slate-500">Measured telemetry only</span></div><div className="mt-3 grid gap-2 lg:grid-cols-3">{findings.map((finding) => <div key={finding.label} className="flex min-h-14 items-start gap-2 rounded-lg border border-slate-800 bg-slate-950/50 p-2.5">{finding.warn ? <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" /> : <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-300" />}<span className="min-w-0 flex-1 text-[11px] leading-4 text-slate-300">{finding.label}<small className="mt-0.5 block text-[9px] text-slate-500">{finding.value}</small></span></div>)}</div></section>;
}

function ResourceSnapshotCharts({ benchmarks }) {
    const item = primaryBenchmark(benchmarks);
    const telemetry = item?.resources?.gpu_telemetry;
    const devices = (telemetry?.devices || []).map((device) => ({ device: device.id?.split(":").slice(-2).join(":"), gpu: (device.utilization_ratio || 0) * 100, memory: (device.memory_utilization_ratio || 0) * 100 }));
    if (!devices.length) return <div className="rounded-2xl border border-slate-800 bg-[#090e18] p-5 text-xs text-slate-500">No per-device xpumd snapshot is available. GPU and memory timelines require telemetry sampling throughout the benchmark.</div>;
    const chart = (title, key, color) => <section className="rounded-xl border border-slate-800/80 bg-[#090e18] p-4"><h2 className="text-sm font-semibold">{title}</h2><p className="mt-1 text-[10px] text-slate-500">Point-in-time device snapshot at {telemetry.captured_at || "evaluation capture"}; not a timeline.</p><div className="mt-2 h-44"><ResponsiveContainer width="100%" height="100%"><BarChart data={devices} margin={{ top: 6, right: 10, left: -8, bottom: 0 }}><CartesianGrid stroke="#1e293b" strokeDasharray="3 3" vertical={false} /><XAxis dataKey="device" stroke="#64748b" tick={{ fontSize: 9 }} /><YAxis domain={[0, 100]} stroke="#64748b" unit="%" tick={{ fontSize: 9 }} /><RechartsTooltip cursor={chartTooltipCursor} contentStyle={chartTooltipStyle} /><Bar dataKey={key} fill={color} radius={[4, 4, 0, 0]} maxBarSize={38} /></BarChart></ResponsiveContainer></div></section>;
    return <div className="grid gap-5 xl:grid-cols-2">{chart("GPU utilization by device", "gpu", "#34d399")}{chart("Device memory usage", "memory", "#a78bfa")}</div>;
}

function DiagnosisPanel({ benchmarks, report }) {
    const item = primaryBenchmark(benchmarks);
    if (!item) return <div className="rounded-2xl border border-slate-800 bg-[#090e18] p-8 text-center text-sm text-slate-500">Diagnosis requires at least one completed benchmark case.</div>;
    const metrics = item.metrics;
    const e2e = metrics.request_latency_ms || percentile(metrics, "request_latency", "p50_ms") || 0;
    const ttft = metrics.ttft_ms || 0;
    const decode = Math.max(0, e2e - ttft);
    const decodeShare = e2e ? decode / e2e * 100 : 0;
    const queue = metrics.schedule_delay?.p50_ms || 0;
    const telemetry = item.resources?.gpu_telemetry;
    const gpu = telemetry ? (telemetry.maximum_utilization_ratio || 0) * 100 : null;
    let bottleneck = "Insufficient evidence";
    let confidence = 45;
    let recommendation = "Collect runtime GPU, queue-depth, and KV-cache time series during the next benchmark.";
    let expected = "Enables evidence-backed tuning";
    if ((metrics.error_rate || 0) >= 1) { bottleneck = "Reliability bound"; confidence = 92; recommendation = "Reduce offered concurrency and inspect failed request logs before performance tuning."; expected = "Restore successful request capacity"; }
    else if (decodeShare >= 70) { bottleneck = "Decode bound"; confidence = gpu == null ? 72 : Math.round(Math.min(95, 65 + gpu * 0.25)); recommendation = "Test a larger batch limit at the next load point; validate TPOT P99 and memory headroom before promotion."; expected = "Potential throughput gain; must be measured"; }
    else if (ttft > decode) { bottleneck = "Prefill / first-token bound"; confidence = 78; recommendation = "Test prefix caching or prefill/decode disaggregation with the same token distribution."; expected = "Lower TTFT for repeated or long prompts"; }
    const bestGain = Math.max(...(report?.comparisons || []).map((row) => row.delta_percent?.throughput_tps).filter(Number.isFinite), 0);
    return <div className="grid gap-3 xl:grid-cols-2"><section className="rounded-xl border border-violet-500/25 bg-gradient-to-br from-[#090e18] to-violet-950/20 p-4"><p className="text-[9px] font-semibold uppercase tracking-[.18em] text-violet-300">Bottleneck detection</p><div className="mt-3 flex items-end justify-between gap-3"><div><p className="text-[10px] text-slate-500">Detected</p><p className="mt-1 text-lg font-semibold text-slate-100">{bottleneck}</p></div><div className="text-right"><p className="text-[10px] text-slate-500">Confidence</p><p className="mt-1 text-lg font-semibold text-violet-200">{confidence}%</p></div></div><div className="mt-3 grid grid-cols-2 gap-x-5 gap-y-2 border-t border-slate-800 pt-3">{[["Decode latency share", `${formatMetric(decodeShare)}%`], ["GPU peak", gpu == null ? "Not captured" : `${formatMetric(gpu)}%`], ["Queue delay P50", `${formatMetric(queue)} ms`], ["Observed Guide gain", bestGain ? `+${formatMetric(bestGain)}%` : "No paired result"]].map(([label, value]) => <div key={label} className="flex justify-between gap-2 text-[10px]"><span className="text-slate-500">{label}</span><span className="text-slate-200">{value}</span></div>)}</div></section><section className="rounded-xl border border-cyan-500/25 bg-gradient-to-br from-[#090e18] to-cyan-950/20 p-4"><p className="text-[9px] font-semibold uppercase tracking-[.18em] text-cyan-300">Performance recommendation</p><p className="mt-3 text-sm leading-5 text-slate-200">{recommendation}</p><div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3"><p className="text-[9px] uppercase tracking-wide text-slate-500">Expected outcome</p><p className="mt-1 text-xs text-emerald-200">{expected}</p></div><p className="mt-2 text-[9px] leading-4 text-slate-500">Rule-based diagnosis from persisted measurements; no unmeasured improvement is claimed.</p></section></div>;
}

export default function OptimizationEvaluationDetails({ onNavigate }) {
    const evaluationId = new URLSearchParams(window.location.search).get("evaluationId") || "";
    const [details, setDetails] = useState(null);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(true);
    const [logs, setLogs] = useState({});
    const [expandedLogs, setExpandedLogs] = useState({});
    const [caseActions, setCaseActions] = useState({});
    const [caseActionErrors, setCaseActionErrors] = useState({});
    const [retryTokens, setRetryTokens] = useState({});
    const [activeSection, setActiveSection] = useState("overview");
    const [caseStatusFilter, setCaseStatusFilter] = useState("all");
    const [showCaseHistory, setShowCaseHistory] = useState(false);
    const [casePage, setCasePage] = useState(1);

    const refreshDeployments = async (currentDetails) => {
        const refreshes = deploymentCases(currentDetails)
            .filter((item) => item.deploymentRunId && item.execution_id && !terminalStatuses.has(item.evaluationCase?.status))
            .map((item) => api(
                `/api/v1/deployments/runs/${encodeURIComponent(item.deploymentRunId)}/cases/${encodeURIComponent(item.id)}/refresh`,
                { method: "POST" },
            ));
        await Promise.allSettled(refreshes);
    };

    const loadDetails = async ({ refreshDeployments: shouldRefreshDeployments = false } = {}) => {
        if (!evaluationId) {
            setError("An evaluation ID is required.");
            setLoading(false);
            return;
        }
        setLoading(true);
        try {
            let nextDetails = await api(`/api/v1/evaluate/workflow-runs/${encodeURIComponent(evaluationId)}/details`);
            if (shouldRefreshDeployments) {
                await refreshDeployments(nextDetails);
                nextDetails = await api(`/api/v1/evaluate/workflow-runs/${encodeURIComponent(evaluationId)}/details`);
            }
            setDetails(nextDetails);
            setError("");
        } catch (nextError) {
            setError(nextError.message);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => { loadDetails(); }, [evaluationId]);

    useEffect(() => {
        if (!details || terminalStatuses.has(details.workflow.status)) return undefined;
        // Poll persisted workflow progress only. Refreshing deployment readiness is an
        // explicit action because some providers perform expensive live calibration.
        const timer = window.setInterval(() => { loadDetails(); }, 5000);
        return () => window.clearInterval(timer);
    }, [details?.workflow.status, evaluationId]);

    const loadLogs = async (item) => {
        if (!item.deploymentRunId || !item.execution_id) return;
        const key = `${item.deploymentRunId}:${item.id}`;
        try {
            setLogs((current) => ({ ...current, [key]: { loading: true } }));
            const payload = await api(`/api/v1/deployments/runs/${encodeURIComponent(item.deploymentRunId)}/cases/${encodeURIComponent(item.id)}/logs`);
            setLogs((current) => ({ ...current, [key]: payload }));
        } catch (nextError) {
            setLogs((current) => ({ ...current, [key]: { error: nextError.message } }));
        }
    };

    const cases = useMemo(() => details ? deploymentCases(details) : [], [details]);
    const benchmarks = useMemo(() => details ? extractBenchmarks(details) : [], [details]);
    const caseSummary = useMemo(() => ({
        failed: cases.filter((item) => ["failed", "cancelled"].includes(item.status)).length,
        active: cases.filter((item) => ["queued", "rendering", "deploying", "running", "benchmarking"].includes(item.status)).length,
        ready: cases.filter((item) => ["ready", "succeeded"].includes(item.status)).length,
    }), [cases]);
    const visibleCases = useMemo(() => {
        const latestAttempts = new Map();
        cases.forEach((item) => {
            const family = `${item.deploymentRunId}:${item.parent_case_id || item.id}`;
            const current = latestAttempts.get(family);
            if (!current || (item.attempt || 0) >= (current.attempt || 0)) latestAttempts.set(family, item);
        });
        const source = showCaseHistory ? cases : [...latestAttempts.values()];
        return source.filter((item) => {
            if (caseStatusFilter === "failed") return ["failed", "cancelled"].includes(item.status);
            if (caseStatusFilter === "active") return ["queued", "rendering", "deploying", "running", "benchmarking"].includes(item.status);
            if (caseStatusFilter === "ready") return ["ready", "succeeded"].includes(item.status);
            return true;
        });
    }, [cases, caseStatusFilter, showCaseHistory]);
    const casePageSize = 6;
    const casePageCount = Math.max(1, Math.ceil(visibleCases.length / casePageSize));
    const pagedCases = visibleCases.slice((casePage - 1) * casePageSize, casePage * casePageSize);
    useEffect(() => { setCasePage(1); }, [caseStatusFilter, showCaseHistory]);
    useEffect(() => { if (casePage > casePageCount) setCasePage(casePageCount); }, [casePage, casePageCount]);
    const sendToSimulate = () => {
        if (!benchmarks.length) return;
        sessionStorage.setItem("prism_simulate_benchmarks", JSON.stringify(benchmarks));
        onNavigate("optimization-simulate");
    };
    const toggleLogs = (item) => {
        const key = `${item.deploymentRunId}:${item.id}`;
        setExpandedLogs((current) => ({ ...current, [key]: !current[key] }));
        if (!logs[key]) loadLogs(item);
    };

    const runCaseAction = async (item, action) => {
        if (!item.deploymentRunId) return;
        const key = `${item.deploymentRunId}:${item.id}`;
        setCaseActions((current) => ({ ...current, [key]: action }));
        setCaseActionErrors((current) => ({ ...current, [key]: "" }));
        try {
            const clusterSessionId = sessionStorage.getItem("prism_cluster_session_id");
            if (clusterSessionId) {
                await api(`/api/v1/deployments/runs/${encodeURIComponent(item.deploymentRunId)}/cluster-session`, {
                    method: "POST",
                    body: JSON.stringify({ cluster_session_id: clusterSessionId }),
                });
            }
            const endpoint = `/api/v1/deployments/runs/${encodeURIComponent(item.deploymentRunId)}/cases/${encodeURIComponent(item.id)}/${action === "delete" ? "clean" : action}`;
            const modelToken = action === "restart" ? (retryTokens[key] || "").trim() : "";
            await api(endpoint, {
                method: "POST",
                body: action === "delete"
                    ? JSON.stringify({ preserve_rendered_overlay: false })
                    : action === "restart" ? JSON.stringify({ model_token: modelToken || null }) : undefined,
            });
            if (modelToken) setRetryTokens((current) => ({ ...current, [key]: "" }));
            await loadDetails();
        } catch (nextError) {
            setCaseActionErrors((current) => ({ ...current, [key]: nextError.message }));
        } finally {
            setCaseActions((current) => ({ ...current, [key]: "" }));
        }
    };
    return <section className="mx-auto flex max-w-[1560px] flex-col gap-5 px-6 py-6 text-slate-100 lg:px-8">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800/70 pb-5">
            <div className="flex items-center gap-3">
                <button title="Back to evaluations" onClick={() => onNavigate("optimization-evaluate")} className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-500 hover:text-cyan-200"><ArrowLeft className="h-4 w-4" /></button>
                <div><p className="text-[9px] font-bold uppercase tracking-[0.2em] text-cyan-400">Optimization / Evaluation</p><h1 className="mt-1 text-2xl font-bold tracking-tight">Benchmark intelligence</h1><p className="mt-1 font-mono text-[10px] text-slate-600">{evaluationId || "No evaluation selected"}</p></div>
            </div>
            <div className="flex items-center gap-2">
                <button title="Download a portable Markdown benchmark report" disabled={!details} onClick={downloadReport} className="inline-flex h-9 items-center gap-2 rounded-lg border border-cyan-500/40 bg-cyan-500/5 px-3 text-xs text-cyan-200 hover:border-cyan-400 disabled:opacity-40"><Download className="h-4 w-4" /> Download report</button>
                <button title="Share this interactive benchmark report" disabled={!details} onClick={shareReport} className="inline-flex h-9 items-center gap-2 rounded-lg border border-violet-500/40 bg-violet-500/5 px-3 text-xs text-violet-200 hover:border-violet-400 disabled:opacity-40"><Share2 className="h-4 w-4" /> {shareStatus || "Share"}</button>
                <button title="Send benchmark results to Simulate & TCO" disabled={!benchmarks.length} onClick={sendToSimulate} className="inline-flex h-9 items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/5 px-3 text-xs text-emerald-200 hover:border-emerald-400 disabled:opacity-40"><Send className="h-4 w-4" /> Send to Simulate &amp; TCO</button>
                <button title="Refresh deployment status and details" onClick={() => loadDetails({ refreshDeployments: true })} className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-500 hover:text-cyan-200"><RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /></button>
            </div>
        </header>
        <nav className="sticky top-0 z-30 flex gap-1 overflow-x-auto rounded-xl border border-slate-800/70 bg-[#080d17]/95 p-1.5 shadow-xl backdrop-blur-xl">{[
            ["overview", "Overview", <Gauge key="overview-icon" className="h-3.5 w-3.5" />], ["performance", "Performance", <Activity key="performance-icon" className="h-3.5 w-3.5" />], ["comparison", "Comparison", <TrendingUp key="comparison-icon" className="h-3.5 w-3.5" />], ["system", "System", <Network key="system-icon" className="h-3.5 w-3.5" />], ["deployments", "Deployments", <Server key="deployments-icon" className="h-3.5 w-3.5" />], ["diagnosis", "Diagnosis", <BrainCircuit key="diagnosis-icon" className="h-3.5 w-3.5" />],
        ].map(([key, label, icon]) => <button key={key} onClick={() => setActiveSection(key)} className={`inline-flex h-9 min-w-max items-center gap-2 rounded-lg px-4 text-xs font-semibold transition ${activeSection === key ? "bg-cyan-500/10 text-cyan-300 shadow-[inset_0_0_0_1px_rgba(34,211,238,.25)]" : "text-slate-500 hover:bg-slate-800/60 hover:text-slate-300"}`}>{icon}{label}</button>)}</nav>
        {error && <div className="flex gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200"><AlertTriangle className="h-4 w-4" />{error}</div>}
        {loading && !details ? <p className="text-sm text-slate-500">Loading evaluation details...</p> : details && <>
            <section className="relative grid gap-px overflow-hidden rounded-2xl border border-slate-800 bg-slate-800 md:grid-cols-4">
                <div className="bg-slate-950/95 p-4"><p className="text-[10px] uppercase tracking-wide text-slate-500">Evaluation</p><p className="mt-2 truncate text-sm">{details.workflow.name || details.workflow.model || details.workflow.id}</p></div>
                <div className="bg-slate-950/95 p-4"><p className="text-[10px] uppercase tracking-wide text-slate-500">Status</p><span className={`mt-2 inline-block rounded-full border px-2.5 py-1 text-xs ${evaluationStatusTone(details.workflow.status)}`}>{details.workflow.status}</span></div>
                <div className="bg-slate-950/95 p-4"><p className="text-[10px] uppercase tracking-wide text-slate-500">Created</p><p className="mt-2 text-sm text-slate-300">{details.workflow.created_at || "-"}</p></div>
                <div className="bg-slate-950/95 p-4"><p className="text-[10px] uppercase tracking-wide text-slate-500">Cases</p><p className="mt-2 text-2xl font-semibold text-slate-100">{cases.length}</p></div>
            </section>
            {details.workflow.error && <div className="border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">{details.workflow.error}</div>}
            {activeSection === "overview" && <div className="space-y-5"><div className="grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(320px,.7fr)]"><DeploymentScorecard benchmarks={benchmarks} workflow={details.workflow} /><PrismAdvisor benchmarks={benchmarks} report={details.report} /></div><div className="grid gap-5 xl:grid-cols-[1fr_1fr_.65fr]"><BenchmarkRadar benchmarks={benchmarks} /><TokenDistribution benchmarks={benchmarks} /><WorkloadSummary benchmarks={benchmarks} /></div></div>}
            {activeSection === "performance" && <div className="space-y-5">{SHOW_LLM_PERFORMANCE_UNDER_LOAD && <ScalingCharts benchmarks={benchmarks} />}<div className="grid gap-5 2xl:grid-cols-2"><ThroughputProfile benchmarks={benchmarks} /><LatencyBreakdown benchmarks={benchmarks} /><LatencyDistribution benchmarks={benchmarks} /><TokenEfficiency benchmarks={benchmarks} /></div><BenchmarkPanel benchmarks={benchmarks} /></div>}
            {activeSection === "comparison" && <div className="space-y-5"><ComparisonEmptyState benchmarks={benchmarks} /><div className="grid gap-5 2xl:grid-cols-2"><PerformanceRanking benchmarks={benchmarks} /><FrontierChart benchmarks={benchmarks} /></div><TopologyComparisonPanel report={details.report} /><ComparisonTable report={details.report} /></div>}
            {activeSection === "system" && <div className="space-y-5"><BenchmarkObservability benchmarks={benchmarks} /><ResourceSnapshotCharts benchmarks={benchmarks} /><SystemIntelligence benchmarks={benchmarks} /></div>}
            {activeSection === "deployments" && <section className="space-y-4">
                <RequestPathSummary benchmarks={benchmarks} />
                <DeploymentTopology cases={cases} benchmarks={benchmarks} />
                <div className="rounded-2xl border border-slate-800/80 bg-[#090e18] p-4 shadow-xl"><div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between"><div><h2 className="flex items-center gap-2 text-sm font-semibold"><Server className="h-4 w-4 text-emerald-300" />Deployment cases</h2><p className="mt-1 text-[10px] text-slate-500">Latest attempt per case is shown by default. Retry history means older attempts of the same deployment case.</p></div><div className="flex flex-wrap items-center gap-2">{[["all", "All", cases.length, "text-slate-300"], ["failed", "Failed", caseSummary.failed, "text-red-300"], ["active", "Active", caseSummary.active, "text-cyan-300"], ["ready", "Ready", caseSummary.ready, "text-emerald-300"]].map(([key, label, count, color]) => <button key={key} onClick={() => setCaseStatusFilter(key)} className={`inline-flex h-8 items-center gap-2 rounded-lg border px-3 text-[10px] font-semibold transition ${caseStatusFilter === key ? "border-cyan-500/35 bg-cyan-500/10" : "border-slate-800 bg-slate-950 hover:border-slate-700"} ${color}`}>{label}<span className="rounded bg-black/25 px-1.5 py-0.5">{count}</span></button>)}<button title={showCaseHistory ? "Hide older retry attempts and keep only the latest attempt" : "Include older retry attempts for each deployment case"} onClick={() => setShowCaseHistory((current) => !current)} className={`h-8 rounded-lg border px-3 text-[10px] ${showCaseHistory ? "border-violet-500/35 bg-violet-500/10 text-violet-200" : "border-slate-800 bg-slate-950 text-slate-400"}`}>{showCaseHistory ? "Hide older retry attempts" : "Show retry history"}</button></div></div>{caseSummary.failed > 0 && <button onClick={() => setCaseStatusFilter("failed")} className="mt-4 flex w-full items-center gap-3 rounded-xl border border-red-500/35 bg-gradient-to-r from-red-950/40 to-red-500/5 p-3 text-left"><span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-red-500/15 text-red-300"><AlertTriangle className="h-5 w-5" /></span><span className="min-w-0 flex-1"><span className="block text-xs font-bold text-red-200">{caseSummary.failed} deployment case{caseSummary.failed === 1 ? " requires" : "s require"} attention</span><span className="mt-0.5 block text-[10px] text-red-300/65">Filter failed cases to inspect errors, logs, and retry actions.</span></span><ChevronRight className="h-4 w-4 text-red-300" /></button>}</div>
                {visibleCases.length ? pagedCases.map((item) => {
                    const key = `${item.deploymentRunId}:${item.id}`;
                    const diagnostics = item.diagnostics?.value || {};
                    const snapshot = diagnostics.snapshot || diagnostics;
                    const log = logs[key];
                    const readiness = diagnostics.readiness || diagnostics.reasons || diagnostics.reason;
                    const logsExpanded = expandedLogs[key];
                    const actionInProgress = caseActions[key];
                    const actionError = caseActionErrors[key];
                    const hasQueuedRetry = cases.some((candidate) => candidate.deploymentRunId === item.deploymentRunId
                        && (candidate.parent_case_id || candidate.id) === (item.parent_case_id || item.id)
                        && candidate.attempt > item.attempt
                        && ["queued", "rendering", "deploying"].includes(candidate.status));
                    const isFailed = ["failed", "cancelled"].includes(item.status);
                    return <article key={key} className={`relative overflow-hidden rounded-xl border p-4 shadow-lg ${isFailed ? "border-red-500/45 bg-gradient-to-r from-red-950/35 via-[#0b0d15] to-[#0b0d15] shadow-red-950/20" : "border-slate-800 bg-[#090e18]"}`}>
                        {isFailed && <span className="absolute inset-y-0 left-0 w-1 bg-red-500" />}
                        <div className="flex flex-wrap items-center gap-2">{isFailed && <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-red-500/15 text-red-300"><AlertTriangle className="h-4 w-4" /></span>}<b className="min-w-0 flex-1 truncate text-sm">{item.guide || item.id}</b>{Number.isInteger(item.attempt) && <span className="rounded border border-slate-600 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300">Attempt {item.attempt}</span>}{item.usedByEvaluation && <span className="rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-200">Used by this evaluation</span>}<span className={`rounded border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide ${evaluationStatusTone(item.status)}`}>{item.status}</span>{item.deploymentStatus && item.deploymentStatus !== item.status && <span className="rounded border border-slate-700 px-2 py-0.5 text-[10px] text-slate-400">Lifecycle {item.deploymentStatus}</span>}</div>
                        <div className="mt-3 grid gap-3 text-xs text-slate-400 md:grid-cols-3"><div><span className="text-slate-600">Namespace</span><p className="mt-1 break-all font-mono text-slate-300">{item.namespace || "-"}</p></div><div><span className="text-slate-600">Endpoint</span><p className="mt-1 break-all font-mono text-slate-300">{item.endpoint || "-"}</p></div><div><span className="text-slate-600">Execution</span><p className="mt-1 font-mono text-slate-300">{item.execution_status || "-"}</p></div></div>
                        {item.failure?.detail && <div className="mt-3 rounded-lg border border-red-500/25 bg-red-500/10 p-3"><p className="text-[9px] font-bold uppercase tracking-wider text-red-400">Failure reason</p><p className="mt-1 break-all text-xs leading-5 text-red-200">{item.failure.detail}</p></div>}
                        {item.status === "failed" && item.failure?.code === "model_access_failed" && <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3"><label className="text-[9px] font-bold uppercase tracking-wider text-amber-300" htmlFor={`model-token-${key}`}>Hugging Face token for this retry</label><input id={`model-token-${key}`} type="password" autoComplete="off" value={retryTokens[key] || ""} onChange={(event) => setRetryTokens((current) => ({ ...current, [key]: event.target.value }))} placeholder="hf_…" className="mt-2 h-9 w-full border border-amber-500/30 bg-slate-950 px-3 text-xs text-slate-100 outline-none focus:border-amber-400" /><p className="mt-2 text-[10px] leading-4 text-amber-100/70">Optional. Use only for a private or gated model. The token is sent to this deployment namespace for the next attempt and is not saved in the configuration artifact or retry history.</p></div>}
                        {item.pendingDeployment ? <p className="mt-4 border-t border-slate-800 pt-3 text-xs text-amber-200">This deployment has not started because the preceding baseline case did not complete successfully.</p> : <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-800 pt-3">{item.execution_id ? <button onClick={() => toggleLogs(item)} className="inline-flex h-8 items-center gap-2 border border-cyan-500/40 px-3 text-xs text-cyan-200"><FileText className="h-3.5 w-3.5" />{log?.loading ? "Loading logs..." : "Deploy logs"}{logsExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</button> : <span className="inline-flex h-8 items-center border border-slate-700 px-3 text-xs text-slate-500">Starting deployment...</span>}{hasQueuedRetry && <span className="inline-flex h-8 items-center border border-cyan-500/40 px-3 text-xs text-cyan-200">Retry attempt is pending</span>}{item.status === "failed" && !hasQueuedRetry && <button title="Retry deployment" disabled={actionInProgress} onClick={() => runCaseAction(item, "restart")} className="inline-flex h-8 items-center gap-2 border border-emerald-500/40 px-3 text-xs text-emerald-200"><RotateCcw className="h-3.5 w-3.5" />Retry</button>}{item.status === "stopped" && !hasQueuedRetry && <button title="Redeploy this paused service" disabled={actionInProgress} onClick={() => runCaseAction(item, "restart")} className="inline-flex h-8 items-center gap-2 border border-emerald-500/40 px-3 text-xs text-emerald-200"><RotateCcw className="h-3.5 w-3.5" />Resume</button>}{item.status === "ready" && <button title="Pause service and release its XPU cards" disabled={actionInProgress} onClick={() => runCaseAction(item, "stop")} className="inline-flex h-8 items-center gap-2 border border-amber-500/40 px-3 text-xs text-amber-100"><Pause className="h-3.5 w-3.5" />Pause</button>}{item.status === "deploying" && <button title="Stop deployment" disabled={actionInProgress} onClick={() => runCaseAction(item, "stop")} className="inline-flex h-8 items-center gap-2 border border-amber-500/40 px-3 text-xs text-amber-100"><Square className="h-3.5 w-3.5" />Stop</button>}{["failed", "stopped", "cleaned", "cleaned_up"].includes(item.status) && <button title="Delete deployment and namespace" disabled={actionInProgress} onClick={() => runCaseAction(item, "delete")} className="inline-flex h-8 items-center gap-2 border border-red-500/40 px-3 text-xs text-red-200"><Trash2 className="h-3.5 w-3.5" />Delete</button>}</div>}{actionError && <p className="mt-3 border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">Deployment action failed: {actionError}</p>}
                        {logsExpanded && <><>{log?.error && <div className="mt-3 flex items-center justify-between gap-3 border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"><span>Log retrieval failed: {log.error}</span><button onClick={() => loadLogs(item)} className="border border-amber-400/40 px-2 py-1 text-amber-100">Retry</button></div>}</>{log && !log.error && <DiagnosticBlock title="Deploy and Kubernetes logs" value={log.entries?.map((entry) => entry.message).join("\n") || "No deployment log entries are available yet."} />}<div className="mt-4 grid gap-4 xl:grid-cols-3"><DiagnosticBlock title="Kubernetes pods" value={snapshot.pods} /><DiagnosticBlock title="Kubernetes events" value={snapshot.events} /><DiagnosticBlock title="Modelserver logs" value={snapshot.modelserver_logs} /></div>{readiness && <DiagnosticBlock title="Latest readiness check" value={readiness} />}</>}
                    </article>;
                }) : <p className="rounded-xl border border-slate-800 bg-slate-950/40 p-8 text-center text-sm text-slate-500">{cases.length ? "No deployment cases match this filter." : "No deployment cases are available for this evaluation."}</p>}
                {visibleCases.length > casePageSize && <div className="flex items-center justify-between border-t border-slate-800/60 pt-3"><span className="text-[10px] text-slate-500">Showing {(casePage - 1) * casePageSize + 1}–{Math.min(casePage * casePageSize, visibleCases.length)} of {visibleCases.length}</span><div className="flex items-center gap-1"><button disabled={casePage === 1} onClick={() => setCasePage((page) => page - 1)} className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-800 px-2.5 text-[10px] text-slate-300 disabled:opacity-30"><ChevronLeft className="h-3.5 w-3.5" />Previous</button><span className="min-w-16 text-center text-[10px] text-slate-400">{casePage} / {casePageCount}</span><button disabled={casePage === casePageCount} onClick={() => setCasePage((page) => page + 1)} className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-800 px-2.5 text-[10px] text-slate-300 disabled:opacity-30">Next<ChevronRight className="h-3.5 w-3.5" /></button></div></div>}
            </section>}
            {activeSection === "diagnosis" && <div className="space-y-3"><ResourceDiagnosis benchmarks={benchmarks} /><DiagnosisPanel benchmarks={benchmarks} report={details.report} /></div>}
        </>}
    </section>;
}
