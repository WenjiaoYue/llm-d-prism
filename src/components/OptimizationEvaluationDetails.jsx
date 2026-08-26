import { useEffect, useState } from "react";
import { Activity, AlertTriangle, ArrowLeft, ChevronDown, ChevronRight, FileText, Gauge, Network, RefreshCw, RotateCcw, Send, Server, Sparkles, Square, Terminal, TrendingUp, Trash2 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Scatter, ScatterChart, Tooltip as RechartsTooltip, XAxis, YAxis } from "recharts";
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
    return "border-amber-500/30 bg-amber-500/10 text-amber-200";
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
            const metrics = entry.case?.metrics;
            if (!metrics) continue;
            const spec = entry.case.configuration || entry.case.spec || {};
            const isBaseline = entry.case.kind === "baseline";
            const deploymentKind = isBaseline ? "baseline-vllm" : spec.guide;
            const usedDeployment = (entry.deployment_cases || []).find((candidate) => candidate.id === entry.case.deployment_case_id)
                || entry.deployment_cases?.[0];
            items.push({
                id: entry.case.id,
                name: `${spec.model || "model"} · ${deploymentKind || "guide"}`.trim(),
                model: spec.model,
                guide: deploymentKind,
                kind: entry.case.kind,
                replicas: spec.decode_replicas || spec.replicas,
                tp: spec.decode_tensor_parallel_size || spec.tensor_parallel_size,
                prefillReplicas: spec.prefill_replicas,
                decodeReplicas: spec.decode_replicas,
                parallelism: spec.benchmark?.parallelism,
                workload: spec.benchmark?.workload,
                resources: usedDeployment?.resource_snapshot,
                metrics,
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

const METRIC_FIELDS = [
    { key: "throughput_tps", label: "Output throughput", unit: "tok/s", betterHigher: true },
    { key: "input_throughput_tps", label: "Input throughput", unit: "tok/s", betterHigher: true },
    { key: "throughput_rps", label: "Request rate", unit: "req/s", betterHigher: true },
    { key: "ttft_ms", label: "TTFT P50", unit: "ms", betterHigher: false },
    { key: "itl_ms", label: "Next token latency (ITL)", unit: "ms", betterHigher: false },
    { key: "tpot_ms", label: "TPOT P50", unit: "ms", betterHigher: false },
    { key: "request_latency_ms", label: "End-to-end P50", unit: "ms", betterHigher: false },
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
            {withMetrics.map((item) => <article key={item.id} className="border border-slate-800 bg-slate-950/40 p-4">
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
    return <section className="overflow-hidden border border-cyan-500/30 bg-gradient-to-br from-slate-950 via-slate-950 to-cyan-950/30">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 p-5">
            <div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-cyan-300">Deployment intelligence</p><h2 className="mt-2 text-xl font-semibold">{item.model || "Model"} · {item.guide || "llm-d"}</h2><p className="mt-1 text-xs text-slate-500">{item.workload || "Benchmark workload"} · TP {item.tp || 1} · {item.replicas || 1} replica{item.replicas === 1 ? "" : "s"}</p></div>
            <div className="flex gap-5 text-right"><div><p className="text-[10px] uppercase text-slate-500">Deployment health</p><p className={`mt-1 text-sm font-semibold ${healthy ? "text-emerald-300" : "text-amber-300"}`}>{healthy ? "● Healthy" : "● Attention"}</p></div><div title={`Deterministic score: ${formatMetric(reliability)} reliability − ${formatMetric(tailPenalty)} TTFT-tail penalty − ${formatMetric(errorPenalty)} error penalty`}><p className="text-[10px] uppercase text-slate-500">Prism score</p><p className="mt-1 text-2xl font-semibold text-cyan-200">{score ?? "-"}<span className="text-xs text-slate-500"> / 100</span></p><p className="mt-1 text-[9px] text-slate-500">Reliability − tail − errors</p></div></div>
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
    const data = ["p50_ms", "p75_ms", "p90_ms", "p95_ms", "p99_ms"].map((key) => ({ percentile: key.replace("_ms", "").toUpperCase(), ttft: distributions.ttft?.[key], itl: distributions.itl?.[key], tpot: distributions.tpot?.[key], endToEnd: distributions.request_latency?.[key] }));
    const series = [
        ["ttft", "TTFT", "#f59e0b"], ["itl", "Next token (ITL)", "#a78bfa"],
        ["tpot", "TPOT", "#34d399"], ["endToEnd", "End-to-end", "#38bdf8"],
    ];
    const toggle = (key) => setSelectedSeries((current) => current.includes(key) ? (current.length === 1 ? current : current.filter((item) => item !== key)) : [...current, key]);
    return <section className="space-y-3"><div className="flex flex-wrap items-center justify-between gap-2"><h2 className="flex items-center gap-2 text-sm font-semibold"><Gauge className="h-4 w-4 text-violet-300" />Latency distribution</h2><div className="flex flex-wrap gap-1">{series.map(([key, label, color]) => <button type="button" key={key} onClick={() => toggle(key)} className={`border px-2 py-1 text-[10px] ${selectedSeries.includes(key) ? "border-slate-500 bg-slate-800 text-slate-100" : "border-slate-800 text-slate-600"}`}><span className="mr-1 inline-block h-2 w-2" style={{ backgroundColor: color }} />{label}</button>)}</div></div><div className="h-80 border border-slate-800 bg-slate-950/40 p-4"><ResponsiveContainer width="100%" height="100%"><BarChart data={data}><CartesianGrid stroke="#1e293b" /><XAxis dataKey="percentile" stroke="#64748b" /><YAxis stroke="#64748b" unit="ms" /><RechartsTooltip cursor={{ fill: "rgba(51,65,85,0.18)" }} contentStyle={{ backgroundColor: "#0f172a", border: "1px solid #334155", borderRadius: 0, color: "#e2e8f0", boxShadow: "0 16px 40px rgba(0,0,0,.45)" }} labelStyle={{ color: "#cbd5e1", fontWeight: 600 }} itemStyle={{ color: "#cbd5e1" }} />{series.filter(([key]) => selectedSeries.includes(key)).map(([key, label, color]) => <Bar key={key} dataKey={key} name={label} fill={color} />)}</BarChart></ResponsiveContainer></div></section>;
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
    return <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><TrendingUp className="h-4 w-4 text-cyan-300" />Performance frontier</h2>
            <div className="flex items-center gap-1">
                {FRONTIER_X_OPTIONS.map((option) => <button key={option.key} onClick={() => setXMetric(option.key)} className={`border px-2 py-1 text-[10px] uppercase ${xMetric === option.key ? "border-cyan-500/50 bg-cyan-500/10 text-cyan-200" : "border-slate-700 text-slate-400 hover:border-slate-500"}`}>{option.label}</button>)}
            </div>
        </div>
        <p className="text-[11px] text-slate-500">Lower {xLabel} and higher throughput is better. {points.length < 3 ? "The current two points compare baseline-vLLM with the Guide; add more configurations for a meaningful Pareto frontier." : "Points marked ★ sit on the optimal frontier — no other measured configuration is faster and higher-throughput at the same time."}</p>
        <div className="border border-slate-800 bg-slate-950/40 p-4" style={{ height: 360 }}>
            <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 10, right: 24, bottom: 28, left: 8 }}>
                    <CartesianGrid stroke="#1e293b" />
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

function ComparisonTable({ report }) {
    const comparisons = report?.comparisons || [];
    if (!comparisons.length) return null;
    return <section className="space-y-3">
        <div><h2 className="flex items-center gap-2 text-sm font-semibold"><FileText className="h-4 w-4 text-emerald-300" />Baseline comparison</h2><p className="mt-1 text-[11px] text-slate-500">Each Guide is compared with its linked plain <span className="text-slate-300">baseline-vllm</span> deployment using the same model, topology and benchmark profile. “base” is that baseline-vLLM result; delta is (Guide − baseline) / baseline.</p></div>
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
                            <p className="text-slate-200">{row.guide}</p>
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
                </tbody>
            </table>
        </div>
    </section>;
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
        const timer = window.setInterval(() => { loadDetails({ refreshDeployments: true }); }, 5000);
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

    const cases = details ? deploymentCases(details) : [];
    const benchmarks = details ? extractBenchmarks(details) : [];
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
            await api(endpoint, {
                method: "POST",
                body: action === "delete" ? JSON.stringify({ preserve_rendered_overlay: false }) : undefined,
            });
            await loadDetails();
        } catch (nextError) {
            setCaseActionErrors((current) => ({ ...current, [key]: nextError.message }));
        } finally {
            setCaseActions((current) => ({ ...current, [key]: "" }));
        }
    };
    return <section className="mx-auto flex max-w-[1500px] flex-col gap-5 px-5 py-7 text-slate-100">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-5">
            <div className="flex items-center gap-3">
                <button title="Back to evaluations" onClick={() => onNavigate("optimization-evaluate")} className="inline-flex h-9 w-9 items-center justify-center border border-slate-700 text-slate-300 hover:border-cyan-500 hover:text-cyan-200"><ArrowLeft className="h-4 w-4" /></button>
                <div><p className="text-xs font-semibold uppercase text-emerald-400">Optimization / Evaluate</p><h1 className="mt-1 text-2xl font-semibold">Evaluation details</h1><p className="mt-1 font-mono text-xs text-slate-500">{evaluationId || "No evaluation selected"}</p></div>
            </div>
            <div className="flex items-center gap-2">
                <button title="Send benchmark results to Simulate & TCO" disabled={!benchmarks.length} onClick={sendToSimulate} className="inline-flex h-9 items-center gap-2 border border-emerald-500/40 px-3 text-xs text-emerald-200 hover:border-emerald-400 disabled:opacity-40"><Send className="h-4 w-4" /> Send to Simulate &amp; TCO</button>
                <button title="Refresh deployment status and details" onClick={() => loadDetails({ refreshDeployments: true })} className="inline-flex h-9 w-9 items-center justify-center border border-slate-700 text-slate-300 hover:border-cyan-500 hover:text-cyan-200"><RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /></button>
            </div>
        </header>
        {error && <div className="flex gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200"><AlertTriangle className="h-4 w-4" />{error}</div>}
        {loading && !details ? <p className="text-sm text-slate-500">Loading evaluation details...</p> : details && <>
            <section className="grid gap-3 border border-slate-800 bg-slate-950/40 p-4 md:grid-cols-4">
                <div><p className="text-[11px] uppercase text-slate-500">Evaluation</p><p className="mt-1 truncate text-sm">{details.workflow.name || details.workflow.model || details.workflow.id}</p></div>
                <div><p className="text-[11px] uppercase text-slate-500">Status</p><span className={`mt-1 inline-block border px-2 py-0.5 text-xs ${tone(details.workflow.status)}`}>{details.workflow.status}</span></div>
                <div><p className="text-[11px] uppercase text-slate-500">Created</p><p className="mt-1 text-sm text-slate-300">{details.workflow.created_at || "-"}</p></div>
                <div><p className="text-[11px] uppercase text-slate-500">Cases</p><p className="mt-1 text-sm text-slate-300">{cases.length}</p></div>
            </section>
            {details.workflow.error && <div className="border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">{details.workflow.error}</div>}
            <DeploymentScorecard benchmarks={benchmarks} workflow={details.workflow} />
            {SHOW_LLM_PERFORMANCE_UNDER_LOAD && <ScalingCharts benchmarks={benchmarks} />}
            <LatencyDistribution benchmarks={benchmarks} />
            <BenchmarkPanel benchmarks={benchmarks} />
            <SystemIntelligence benchmarks={benchmarks} />
            <FrontierChart benchmarks={benchmarks} />
            <ComparisonTable report={details.report} />
            <PrismAdvisor benchmarks={benchmarks} report={details.report} />
            <section className="space-y-4">
                <h2 className="flex items-center gap-2 text-sm font-semibold"><Server className="h-4 w-4 text-emerald-300" />Deployments</h2>
                {cases.length ? cases.map((item) => {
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
                    return <article key={key} className="border border-slate-800 bg-slate-950/40 p-4">
                        <div className="flex flex-wrap items-center gap-2"><b className="min-w-0 flex-1 truncate text-sm">{item.guide || item.id}</b>{Number.isInteger(item.attempt) && <span className="border border-slate-600 bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300">Attempt {item.attempt}</span>}{item.usedByEvaluation && <span className="border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[10px] text-cyan-200">Used by this evaluation</span>}<span className={`border px-2 py-0.5 text-[10px] ${tone(item.status)}`}>Evaluation {item.status}</span>{item.deploymentStatus && item.deploymentStatus !== item.status && <span className="border border-slate-700 px-2 py-0.5 text-[10px] text-slate-400">Current lifecycle {item.deploymentStatus}</span>}</div>
                        <div className="mt-3 grid gap-3 text-xs text-slate-400 md:grid-cols-3"><div><span className="text-slate-600">Namespace</span><p className="mt-1 break-all font-mono text-slate-300">{item.namespace || "-"}</p></div><div><span className="text-slate-600">Endpoint</span><p className="mt-1 break-all font-mono text-slate-300">{item.endpoint || "-"}</p></div><div><span className="text-slate-600">Execution</span><p className="mt-1 font-mono text-slate-300">{item.execution_status || "-"}</p></div></div>
                        {item.failure?.detail && <p className="mt-3 break-all text-sm text-red-300">{item.failure.detail}</p>}
                        {item.pendingDeployment ? <p className="mt-4 border-t border-slate-800 pt-3 text-xs text-amber-200">This deployment has not started because the preceding baseline case did not complete successfully.</p> : <div className="mt-4 flex flex-wrap gap-2 border-t border-slate-800 pt-3">{item.execution_id ? <button onClick={() => toggleLogs(item)} className="inline-flex h-8 items-center gap-2 border border-cyan-500/40 px-3 text-xs text-cyan-200"><FileText className="h-3.5 w-3.5" />{log?.loading ? "Loading logs..." : "Deploy logs"}{logsExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</button> : <span className="inline-flex h-8 items-center border border-slate-700 px-3 text-xs text-slate-500">Starting deployment...</span>}{hasQueuedRetry && <span className="inline-flex h-8 items-center border border-cyan-500/40 px-3 text-xs text-cyan-200">Retry attempt is pending</span>}{["failed", "stopped"].includes(item.status) && !hasQueuedRetry && <button title="Retry deployment" disabled={actionInProgress} onClick={() => runCaseAction(item, "restart")} className="inline-flex h-8 items-center gap-2 border border-emerald-500/40 px-3 text-xs text-emerald-200"><RotateCcw className="h-3.5 w-3.5" />Retry</button>}{["ready", "deploying"].includes(item.status) && <button title="Stop deployment" disabled={actionInProgress} onClick={() => runCaseAction(item, "stop")} className="inline-flex h-8 items-center gap-2 border border-amber-500/40 px-3 text-xs text-amber-100"><Square className="h-3.5 w-3.5" />Stop</button>}{["failed", "stopped", "cleaned", "cleaned_up"].includes(item.status) && <button title="Delete deployment and namespace" disabled={actionInProgress} onClick={() => runCaseAction(item, "delete")} className="inline-flex h-8 items-center gap-2 border border-red-500/40 px-3 text-xs text-red-200"><Trash2 className="h-3.5 w-3.5" />Delete</button>}</div>}{actionError && <p className="mt-3 border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">Retry failed: {actionError}</p>}
                        {logsExpanded && <><>{log?.error && <div className="mt-3 flex items-center justify-between gap-3 border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100"><span>Log retrieval failed: {log.error}</span><button onClick={() => loadLogs(item)} className="border border-amber-400/40 px-2 py-1 text-amber-100">Retry</button></div>}</>{log && !log.error && <DiagnosticBlock title="Deploy and Kubernetes logs" value={log.entries?.map((entry) => entry.message).join("\n") || "No deployment log entries are available yet."} />}<div className="mt-4 grid gap-4 xl:grid-cols-3"><DiagnosticBlock title="Kubernetes pods" value={snapshot.pods} /><DiagnosticBlock title="Kubernetes events" value={snapshot.events} /><DiagnosticBlock title="Modelserver logs" value={snapshot.modelserver_logs} /></div>{readiness && <DiagnosticBlock title="Latest readiness check" value={readiness} />}</>}
                    </article>;
                }) : <p className="border border-slate-800 p-4 text-sm text-slate-500">No deployment cases are available for this evaluation.</p>}
            </section>
        </>}
    </section>;
}
