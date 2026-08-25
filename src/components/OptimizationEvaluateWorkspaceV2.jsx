import { useEffect, useState } from "react";
import {
    Activity,
    AlertTriangle,
    ChevronRight,
    Clock3,
    Plus,
    Play,
    RefreshCw,
    RotateCcw,
    Server,
    Square,
    Trash2,
    X,
} from "lucide-react";

const terminalStatuses = new Set(["succeeded", "failed", "cancelled"]);
const inputClass =
    "mt-1 h-9 w-full border border-slate-700 bg-slate-950 px-2 text-xs text-slate-100 outline-none focus:border-cyan-500";
const defaultRuntime = {
    image_mode: "use-upstream-image",
    image: "ghcr.io/llm-d/llm-d-xpu:v0.8.0",
    build_source_url: "",
    build_image_name: "",
    http_proxy: "http://proxy.ims.intel.com:911",
    https_proxy: "http://proxy.ims.intel.com:911",
    no_proxy: "intel.com,.intel.com,localhost,127.0.0.1",
};
const newWorkload = (id) => ({
    id,
    guide: "optimized-baseline",
    guide_variant: "",
    model: "Qwen/Qwen3-0.6B",
    mount_path: "",
    replicas: 1,
    tensor_parallel_size: 1,
    prefill_replicas: 1,
    prefill_tensor_parallel_size: 1,
    decode_replicas: 1,
    decode_tensor_parallel_size: 1,
    include_baseline: true,
    custom_parameters: [],
    benchmark: {
        harness: "inference-perf",
        workload: "sanity_random.yaml",
        parallelism: 1,
        wait_timeout_seconds: 7200,
    },
});

async function api(path, options = {}) {
    const response = await fetch(path, {
        headers: {
            "Content-Type": "application/json",
            ...(options.headers || {}),
        },
        ...options,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok)
        throw new Error(
            payload.detail ||
                payload.error ||
                `Request failed (${response.status})`,
        );
    return payload;
}

function tone(status) {
    if (["succeeded", "ready"].includes(status))
        return "border-emerald-500/30 bg-emerald-500/10 text-emerald-200";
    if (["failed", "cancelled"].includes(status))
        return "border-red-500/30 bg-red-500/10 text-red-200";
    if (["running", "benchmarking"].includes(status))
        return "border-cyan-500/30 bg-cyan-500/10 text-cyan-200";
    return "border-amber-500/30 bg-amber-500/10 text-amber-200";
}

function Metric({ label, value, suffix = "" }) {
    return (
        <div className="border border-slate-800 p-3 text-xs text-slate-500">
            {label}
            <b className="mt-1 block text-base text-slate-100">
                {value ?? "-"}
                {value != null ? suffix : ""}
            </b>
        </div>
    );
}

function WorkloadEditor({ value, index, guides, onChange, onRemove }) {
    const selectedGuide = guides.find((guide) => guide.id === value.guide);
    const updateBenchmark = (patch) =>
        onChange({ benchmark: { ...value.benchmark, ...patch } });
    const updateParameter = (parameterIndex, patch) =>
        onChange({
            custom_parameters: value.custom_parameters.map((item, current) =>
                current === parameterIndex ? { ...item, ...patch } : item,
            ),
        });
    return (
        <article className="border border-slate-800 bg-slate-950/40 p-4">
            <div className="mb-3 flex items-center justify-between">
                <b className="text-xs">Workload {index + 1}</b>
                {onRemove && (
                    <button type="button" onClick={onRemove}>
                        <X className="h-4 w-4 text-slate-500" />
                    </button>
                )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="text-xs text-slate-400">
                    ID
                    <input
                        className={inputClass}
                        value={value.id}
                        onChange={(event) =>
                            onChange({ id: event.target.value })
                        }
                    />
                </label>
                <label className="text-xs text-slate-400">
                    Guide
                    <select
                        className={inputClass}
                        value={value.guide}
                        onChange={(event) =>
                            onChange({ guide: event.target.value })
                        }
                    >
                        {guides.map((guide) => (
                            <option
                                key={guide.id}
                                value={guide.id}
                                disabled={!guide.supported}
                            >
                                {guide.id}
                                {guide.supported ? "" : " (discovered only)"}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="sm:col-span-2 text-xs text-slate-400">
                    Model
                    <input
                        className={inputClass}
                        value={value.model}
                        onChange={(event) =>
                            onChange({ model: event.target.value })
                        }
                    />
                </label>
                <label className="sm:col-span-2 text-xs text-slate-400">
                    Model mount path (optional)
                    <input
                        className={inputClass}
                        placeholder="/models/Qwen3-0.6B"
                        value={value.mount_path}
                        onChange={(event) =>
                            onChange({ mount_path: event.target.value })
                        }
                    />
                </label>
            </div>
            {selectedGuide?.variants?.length > 0 && (
                <label className="mt-3 block text-xs text-slate-400">
                    Variant
                    <select
                        className={inputClass}
                        value={value.guide_variant || selectedGuide.variants[0]}
                        onChange={(event) =>
                            onChange({ guide_variant: event.target.value })
                        }
                    >
                        {selectedGuide.variants.map((variant) => (
                            <option key={variant}>{variant}</option>
                        ))}
                    </select>
                </label>
            )}
            {value.guide === "pd-disaggregation" ? (
                <div className="mt-3 grid grid-cols-2 gap-3 lg:grid-cols-4">
                    {[
                        ["Prefill replicas", "prefill_replicas"],
                        ["Prefill TP", "prefill_tensor_parallel_size"],
                        ["Decode replicas", "decode_replicas"],
                        ["Decode TP", "decode_tensor_parallel_size"],
                    ].map(([label, key]) => (
                        <label key={key} className="text-xs text-slate-400">
                            {label}
                            <input
                                type="number"
                                min="1"
                                className={inputClass}
                                value={value[key]}
                                onChange={(event) =>
                                    onChange({
                                        [key]: Number(event.target.value),
                                    })
                                }
                            />
                        </label>
                    ))}
                </div>
            ) : (
                <div className="mt-3 grid grid-cols-2 gap-3">
                    <label className="text-xs text-slate-400">
                        Replicas
                        <input
                            type="number"
                            min="1"
                            className={inputClass}
                            value={value.replicas}
                            onChange={(event) =>
                                onChange({
                                    replicas: Number(event.target.value),
                                })
                            }
                        />
                    </label>
                    <label className="text-xs text-slate-400">
                        TP
                        <input
                            type="number"
                            min="1"
                            className={inputClass}
                            value={value.tensor_parallel_size}
                            onChange={(event) =>
                                onChange({
                                    tensor_parallel_size: Number(
                                        event.target.value,
                                    ),
                                })
                            }
                        />
                    </label>
                </div>
            )}
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
                <label className="text-xs text-slate-400">
                    Harness
                    <select
                        className={inputClass}
                        value={value.benchmark.harness}
                        onChange={(event) =>
                            updateBenchmark({ harness: event.target.value })
                        }
                    >
                        <option>inference-perf</option>
                        <option>guidellm</option>
                        <option>vllm-benchmark</option>
                    </select>
                </label>
                <label className="text-xs text-slate-400">
                    Profile
                    <input
                        className={inputClass}
                        value={value.benchmark.workload}
                        onChange={(event) =>
                            updateBenchmark({ workload: event.target.value })
                        }
                    />
                </label>
                <label className="flex items-end gap-2 pb-2 text-xs">
                    <input
                        type="checkbox"
                        checked={value.include_baseline}
                        onChange={(event) =>
                            onChange({ include_baseline: event.target.checked })
                        }
                    />
                    Run deduplicated baseline
                </label>
            </div>
            <div className="mt-3">
                <div className="mb-2 flex justify-between">
                    <span className="text-xs text-slate-500">
                        Custom parameters
                    </span>
                    <button
                        type="button"
                        className="text-xs text-cyan-300"
                        onClick={() =>
                            onChange({
                                custom_parameters: [
                                    ...value.custom_parameters,
                                    {
                                        target: "both",
                                        kind: "argument",
                                        name: "block-size",
                                        value: "64",
                                    },
                                ],
                            })
                        }
                    >
                        + Add parameter
                    </button>
                </div>
                {value.custom_parameters.map((parameter, parameterIndex) => (
                    <div
                        key={parameterIndex}
                        className="mb-2 grid grid-cols-2 gap-2 lg:grid-cols-[90px_105px_1fr_1fr_28px]"
                    >
                        <select
                            className={inputClass}
                            value={parameter.target}
                            onChange={(event) =>
                                updateParameter(parameterIndex, {
                                    target: event.target.value,
                                })
                            }
                        >
                            <option>both</option>
                            <option>prefill</option>
                            <option>decode</option>
                        </select>
                        <select
                            className={inputClass}
                            value={parameter.kind}
                            onChange={(event) =>
                                updateParameter(parameterIndex, {
                                    kind: event.target.value,
                                })
                            }
                        >
                            <option value="argument">CLI arg</option>
                            <option value="environment">Env</option>
                        </select>
                        <input
                            className={inputClass}
                            value={parameter.name}
                            onChange={(event) =>
                                updateParameter(parameterIndex, {
                                    name: event.target.value,
                                })
                            }
                        />
                        <input
                            className={inputClass}
                            value={parameter.value}
                            onChange={(event) =>
                                updateParameter(parameterIndex, {
                                    value: event.target.value,
                                })
                            }
                        />
                        <button
                            type="button"
                            onClick={() =>
                                onChange({
                                    custom_parameters:
                                        value.custom_parameters.filter(
                                            (_item, current) =>
                                                current !== parameterIndex,
                                        ),
                                })
                            }
                        >
                            <X className="mt-2 h-4 w-4 text-slate-500" />
                        </button>
                    </div>
                ))}
            </div>
        </article>
    );
}

function RunDetails({ details, onRefresh }) {
    const [logs, setLogs] = useState({});
    const loadLogs = async (entry, deploymentCase) => {
        const key = `${entry.case.id}:${deploymentCase.id}`;
        try {
            const payload = await api(
                `/api/v1/deployments/runs/${entry.case.deployment_run_id}/cases/${deploymentCase.id}/logs`,
            );
            setLogs((current) => ({ ...current, [key]: payload }));
        } catch (error) {
            setLogs((current) => ({
                ...current,
                [key]: { error: error.message },
            }));
        }
    };
    if (!details) return null;
    return (
        <section className="border border-slate-800 bg-slate-950/40 p-5">
            <div className="mb-4 flex justify-between">
                <h2 className="text-sm font-semibold">
                    Evaluation details ·{" "}
                    {details.workflow.name || details.workflow.id}
                </h2>
                <button onClick={onRefresh}>
                    <RefreshCw className="h-4 w-4" />
                </button>
            </div>
            {details.cases ? (
                <div className="space-y-4">
                    {details.cases.map((entry) => (
                        <article
                            key={entry.case.id}
                            className="border border-slate-800 p-4"
                        >
                            <div className="flex gap-2">
                                <b className="text-xs">
                                    {entry.case.kind} · {entry.case.spec.guide}
                                </b>
                                <span
                                    className={`border px-2 py-0.5 text-[10px] ${tone(entry.case.status)}`}
                                >
                                    {entry.case.status}
                                </span>
                            </div>
                            <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-4">
                                <Metric
                                    label="TPS"
                                    value={entry.case.metrics?.throughput_tps}
                                />
                                <Metric
                                    label="RPS"
                                    value={entry.case.metrics?.throughput_rps}
                                />
                                <Metric
                                    label="TTFT"
                                    value={entry.case.metrics?.ttft_ms}
                                    suffix=" ms"
                                />
                                <Metric
                                    label="TPOT"
                                    value={entry.case.metrics?.tpot_ms}
                                    suffix=" ms"
                                />
                            </div>
                            {entry.deployment_cases?.map((item) => {
                                const key = `${entry.case.id}:${item.id}`;
                                return (
                                    <div
                                        key={item.id}
                                        className="mt-3 border-t border-slate-800 pt-3 text-xs text-slate-500"
                                    >
                                        Deploy{" "}
                                        <span
                                            className={`border px-1.5 ${tone(item.status)}`}
                                        >
                                            {item.status}
                                        </span>{" "}
                                        ·{" "}
                                        <span className="font-mono">
                                            {item.namespace || "-"}
                                        </span>{" "}
                                        ·{" "}
                                        <span className="font-mono">
                                            {item.endpoint || "-"}
                                        </span>
                                        <button
                                            onClick={() =>
                                                loadLogs(entry, item)
                                            }
                                            className="ml-2 text-cyan-300"
                                        >
                                            View logs
                                        </button>
                                        {item.failure?.detail && (
                                            <p className="mt-2 text-red-300">
                                                {item.failure.detail}
                                            </p>
                                        )}
                                        {logs[key] && (
                                            <pre className="mt-2 max-h-64 overflow-auto bg-black/30 p-2 text-[11px] text-slate-400">
                                                {logs[key].error ||
                                                    logs[key].entries
                                                        ?.map(
                                                            (line) =>
                                                                line.message,
                                                        )
                                                        .join("\n") ||
                                                    JSON.stringify(
                                                        logs[key],
                                                        null,
                                                        2,
                                                    )}
                                            </pre>
                                        )}
                                    </div>
                                );
                            })}
                            {entry.evaluation?.output && (
                                <p className="mt-2 break-all text-[11px] text-slate-500">
                                    Report root: {entry.evaluation.output}
                                </p>
                            )}
                        </article>
                    ))}
                    {details.report && (
                        <div>
                            <h3 className="mb-2 text-sm font-semibold">
                                Baseline comparison report
                            </h3>
                            {details.report.comparisons.map((item) => (
                                <div
                                    key={item.guide_case_id}
                                    className="mb-2 border border-slate-800 p-3 text-xs"
                                >
                                    <b>
                                        {item.workload_id} · {item.guide}
                                    </b>
                                    <pre className="mt-2 text-slate-400">
                                        {JSON.stringify(
                                            item.delta_percent,
                                            null,
                                            2,
                                        )}
                                    </pre>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            ) : details.deployment ? (
                <div className="space-y-3">
                    <div className="flex gap-2 text-xs text-slate-500">
                        Deployment
                        <span className={`border px-1.5 ${tone(details.deployment.status)}`}>
                            {details.deployment.status}
                        </span>
                        <span className="font-mono">{details.deployment.id}</span>
                    </div>
                    {details.deployment.cases.map((item) => (
                        <article key={item.id} className="border border-slate-800 p-4 text-xs">
                            <div className="flex gap-2">
                                <b className="min-w-0 flex-1 truncate">{item.guide || item.id}</b>
                                <span className={`border px-1.5 ${tone(item.status)}`}>
                                    {item.status}
                                </span>
                            </div>
                            <p className="mt-2 font-mono text-[11px] text-slate-500">
                                {item.namespace || "-"} · {item.endpoint || "-"}
                            </p>
                            {item.failure?.detail && (
                                <p className="mt-2 break-all text-red-300">{item.failure.detail}</p>
                            )}
                            {item.diagnostics?.value?.reasons?.length > 0 && (
                                <pre className="mt-2 max-h-48 overflow-auto bg-black/30 p-2 text-[11px] text-slate-400">
                                    {item.diagnostics.value.reasons.join("\n")}
                                </pre>
                            )}
                        </article>
                    ))}
                    {details.workflow.error && (
                        <p className="break-all text-sm text-red-300">{details.workflow.error}</p>
                    )}
                </div>
            ) : (
                <p className="text-sm text-slate-500">No deployment details are available for this evaluation.</p>
            )}
        </section>
    );
}

export default function OptimizationEvaluateWorkspaceV2({ onNavigate }) {
    const [name, setName] = useState("Evaluation");
    const [source, setSource] = useState({
        location: "/root/wenxin/llm-d",
        branch: "",
    });
    const [resolvedSource, setResolvedSource] = useState(null);
    const [runtime, setRuntime] = useState(defaultRuntime);
    const [prefilledCount] = useState(() => {
        try {
            const raw = sessionStorage.getItem("prism_evaluate_prefill_workloads");
            if (raw) {
                const parsed = JSON.parse(raw);
                return Array.isArray(parsed) ? parsed.length : 0;
            }
        } catch {
            // Ignore malformed prefill payloads.
        }
        return 0;
    });
    const [prefillDismissed, setPrefillDismissed] = useState(false);
    const [workloads, setWorkloads] = useState(() => {
        try {
            const raw = sessionStorage.getItem("prism_evaluate_prefill_workloads");
            if (raw) {
                sessionStorage.removeItem("prism_evaluate_prefill_workloads");
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed) && parsed.length)
                    return parsed.map((item, index) => ({
                        ...newWorkload(item.id || `workload-${index + 1}`),
                        ...item,
                    }));
            }
        } catch {
            // Ignore malformed prefill payloads and fall back to a blank workload.
        }
        return [newWorkload("workload-1")];
    });
    const [runs, setRuns] = useState([]);
    const [session, setSession] = useState(null);
    const [busy, setBusy] = useState(false);
    const [resolvingSource, setResolvingSource] = useState(false);
    const [sourceError, setSourceError] = useState("");
    const [error, setError] = useState("");
    const sessionId = sessionStorage.getItem("prism_cluster_session_id") || "";

    // Mode B — benchmark an already-deployed service (no redeploy) via POST /runs.
    const [readyDeployments, setReadyDeployments] = useState([]);
    const [benchTargetId, setBenchTargetId] = useState("");
    const [benchParams, setBenchParams] = useState({
        harness: "inference-perf",
        workload: "sanity_random.yaml",
        parallelism: 1,
    });
    const [benchBusy, setBenchBusy] = useState(false);
    const [benchNotice, setBenchNotice] = useState("");

    const loadReadyDeployments = async () => {
        try {
            const payload = await api("/api/v1/evaluate/deployments");
            const items = payload.items || [];
            setReadyDeployments(items);
            setBenchTargetId((current) =>
                items.some((item) => item.deployment_execution_id === current)
                    ? current
                    : items[0]?.deployment_execution_id || "",
            );
        } catch {
            // Non-fatal: the existing-deployment picker just stays empty.
        }
    };

    const runExistingBenchmark = async () => {
        if (!benchTargetId) return;
        setBenchBusy(true);
        setError("");
        setBenchNotice("");
        try {
            await api("/api/v1/evaluate/runs", {
                method: "POST",
                body: JSON.stringify({
                    deployment_execution_id: benchTargetId,
                    harness: benchParams.harness,
                    workload: benchParams.workload,
                    parallelism: Number(benchParams.parallelism),
                }),
            });
            setBenchNotice("Benchmark started against the selected deployment.");
            await loadRuns();
        } catch (nextError) {
            setError(nextError.message);
        } finally {
            setBenchBusy(false);
        }
    };

    const loadRuns = async () =>
        setRuns((await api("/api/v1/evaluate/workflow-runs")).items || []);
    const resolveSource = async () => {
        setResolvingSource(true);
        setError("");
        setSourceError("");
        setResolvedSource(null);
        try {
            const resolved = await api("/api/v1/evaluate/sources/resolve", {
                method: "POST",
                body: JSON.stringify(source),
            });
            setResolvedSource(resolved);
            return resolved;
        } catch (nextError) {
            setError(nextError.message);
            setSourceError(nextError.message);
            throw nextError;
        } finally {
            setResolvingSource(false);
        }
    };
    useEffect(() => {
        Promise.all([
            loadRuns(),
            loadReadyDeployments(),
            resolveSource(),
            sessionId
                ? api(
                      `/api/cluster-overview/sessions/${encodeURIComponent(sessionId)}`,
                  ).then(setSession)
                : Promise.resolve(),
        ]).catch((nextError) => setError(nextError.message));
    }, []);
    useEffect(() => {
        if (!runs.some((run) => !terminalStatuses.has(run.status)))
            return undefined;
        const timer = window.setInterval(() => {
            loadRuns();
            loadReadyDeployments();
        }, 5000);
        return () => window.clearInterval(timer);
    }, [runs]);

    const updateWorkload = (index, patch) =>
        setWorkloads((items) =>
            items.map((item, current) =>
                current === index ? { ...item, ...patch } : item,
            ),
        );
    const start = async () => {
        setBusy(true);
        setError("");
        try {
            if (!session) throw new Error("Connect a cluster before starting.");
            if (!resolvedSource) throw new Error("Resolve the source first.");
            await api("/api/v1/evaluate/evaluations", {
                method: "POST",
                body: JSON.stringify({
                    name,
                    cluster_session_id: session.id,
                    source,
                    runtime,
                    workloads,
                }),
            });
            await loadRuns();
        } catch (nextError) {
            setError(nextError.message);
        } finally {
            setBusy(false);
        }
    };
    const action = async (run, name) => {
        try {
            await api(
                `/api/v1/evaluate/workflow-runs/${run.id}${name === "delete" ? "" : `/${name}`}`,
                { method: name === "delete" ? "DELETE" : "POST" },
            );
            await loadRuns();
        } catch (nextError) {
            setError(nextError.message);
        }
    };

    return (
        <section className="mx-auto flex max-w-[1500px] flex-col gap-5 px-5 py-7 text-slate-100">
            <header className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-800 pb-5">
                <div>
                    <p className="text-xs font-semibold uppercase text-emerald-400">
                        Optimization
                    </p>
                    <h1 className="mt-1 text-2xl font-semibold">Evaluate</h1>
                    <p className="mt-2 text-sm text-slate-400">
                        Deploy Guides and deduplicated baselines sequentially,
                        then compare local llm-d-benchmark results.
                    </p>
                </div>
                <button
                    onClick={() => onNavigate("optimization-cluster")}
                    className="inline-flex h-9 items-center gap-2 border border-slate-700 px-3 text-xs"
                >
                    <Server className="h-4 w-4" />
                    {session
                        ? `${session.serverId} connected`
                        : "Connect cluster"}
                </button>
            </header>
            {error && (
                <div className="flex gap-2 border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
                    <AlertTriangle className="h-4 w-4" />
                    {error}
                </div>
            )}
            {prefilledCount > 0 && !prefillDismissed && (
                <div className="flex items-center justify-between gap-2 border border-cyan-500/30 bg-cyan-500/10 p-3 text-sm text-cyan-200">
                    <span>Prefilled {prefilledCount} workload{prefilledCount > 1 ? "s" : ""} from Configuration.</span>
                    <button type="button" onClick={() => setPrefillDismissed(true)} className="text-cyan-300 hover:text-cyan-100">
                        <X className="h-4 w-4" />
                    </button>
                </div>
            )}
            {!session && (
                <div className="flex flex-wrap items-center justify-between gap-3 border border-amber-500/30 bg-amber-500/10 p-4">
                    <div className="flex items-start gap-2">
                        <Server className="mt-0.5 h-4 w-4 text-amber-300" />
                        <div>
                            <p className="text-sm font-semibold text-amber-100">No cluster connected</p>
                            <p className="mt-0.5 text-xs text-amber-200/80">
                                Evaluate deploys and benchmarks on a connected cluster. Connect one in Cluster overview to enable deploy and benchmark.
                            </p>
                        </div>
                    </div>
                    <button type="button" onClick={() => onNavigate("optimization-cluster")} className="inline-flex h-9 items-center gap-2 border border-amber-500/50 bg-amber-500/10 px-3 text-xs text-amber-100 hover:border-amber-400">
                        <Server className="h-4 w-4" /> Connect cluster
                    </button>
                </div>
            )}
            <section className="border border-slate-800 bg-slate-950/40 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                        <h2 className="text-sm font-semibold">Benchmark an existing deployment</h2>
                        <p className="mt-0.5 text-xs text-slate-400">Run llm-d-benchmark against an already-deployed service — no redeploy.</p>
                    </div>
                    <button type="button" onClick={loadReadyDeployments} className="inline-flex h-8 items-center gap-2 border border-slate-700 px-2 text-xs text-slate-300">
                        <RefreshCw className="h-3.5 w-3.5" /> Refresh
                    </button>
                </div>
                {readyDeployments.length === 0 ? (
                    <div className="border border-dashed border-slate-700 bg-slate-900/30 p-3 text-xs text-slate-500">
                        No ready deployments yet. Start an evaluation below to deploy one, or generate a configuration first.
                    </div>
                ) : (
                    <div className="grid gap-3 md:grid-cols-2">
                        <div className="md:col-span-2">
                            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Deployment</span>
                            <select className={inputClass} value={benchTargetId} onChange={(event) => setBenchTargetId(event.target.value)}>
                                {readyDeployments.map((item) => (
                                    <option key={item.deployment_execution_id} value={item.deployment_execution_id}>
                                        {item.model} · {item.namespace || "default"} · {item.endpoint}
                                    </option>
                                ))}
                            </select>
                        </div>
                        <div>
                            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Harness</span>
                            <input className={inputClass} value={benchParams.harness} onChange={(event) => setBenchParams((previous) => ({ ...previous, harness: event.target.value }))} />
                        </div>
                        <div>
                            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Workload</span>
                            <input className={inputClass} value={benchParams.workload} onChange={(event) => setBenchParams((previous) => ({ ...previous, workload: event.target.value }))} />
                        </div>
                        <div>
                            <span className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Parallelism</span>
                            <input type="number" min="1" max="32" className={inputClass} value={benchParams.parallelism} onChange={(event) => setBenchParams((previous) => ({ ...previous, parallelism: event.target.value }))} />
                        </div>
                        <div className="flex items-end justify-end">
                            <button type="button" disabled={benchBusy || !benchTargetId} onClick={runExistingBenchmark} className="inline-flex h-9 items-center gap-2 border border-emerald-500 bg-emerald-500/10 px-3 text-xs text-emerald-200 disabled:opacity-40">
                                <Play className="h-4 w-4" /> Run benchmark
                            </button>
                        </div>
                    </div>
                )}
                {benchNotice && <p className="mt-2 text-xs text-emerald-300">{benchNotice}</p>}
            </section>
            <div className="grid gap-5 xl:grid-cols-[minmax(0,1.15fr)_minmax(420px,0.85fr)]">
                <form
                    onSubmit={(event) => {
                        event.preventDefault();
                        start();
                    }}
                    className="space-y-4"
                >
                    <section className="border border-slate-800 bg-slate-950/40 p-4">
                        <h2 className="mb-3 text-sm font-semibold">
                            Source and runtime
                        </h2>
                        <div className="grid gap-3 md:grid-cols-3">
                            <label className="md:col-span-2 text-xs text-slate-400">
                                GitHub URL or local LLM_D_ROOT
                                <input
                                    className={inputClass}
                                    value={source.location}
                                    onChange={(event) => {
                                        setSource({
                                            ...source,
                                            location: event.target.value,
                                        });
                                        setResolvedSource(null);
                                        setSourceError("");
                                    }}
                                />
                            </label>
                            <label className="text-xs text-slate-400">
                                Branch
                                <input
                                    className={inputClass}
                                    value={source.branch}
                                    onChange={(event) => {
                                        setSource({
                                            ...source,
                                            branch: event.target.value,
                                        });
                                        setResolvedSource(null);
                                        setSourceError("");
                                    }}
                                />
                            </label>
                        </div>
                        <button
                            type="button"
                            disabled={resolvingSource}
                            onClick={() => resolveSource().catch(() => {})}
                            className="mt-3 inline-flex h-8 items-center gap-2 border border-cyan-500/40 px-3 text-xs text-cyan-200 disabled:cursor-wait disabled:opacity-60"
                        >
                            <RefreshCw
                                className={`h-3.5 w-3.5 ${resolvingSource ? "animate-spin" : ""}`}
                            />
                            {resolvingSource
                                ? "Resolving source..."
                                : "Resolve source"}
                        </button>
                        {sourceError && (
                            <p className="mt-2 break-all border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-200">
                                {sourceError}
                            </p>
                        )}
                        {resolvedSource && (
                            <p className="mt-2 break-all font-mono text-[11px] text-emerald-300">
                                LLM_D_ROOT={resolvedSource.root} ·{" "}
                                {resolvedSource.guides.length} guides found
                            </p>
                        )}
                        <div className="mt-4 grid gap-3 md:grid-cols-3">
                            <label className="text-xs text-slate-400">
                                Image mode
                                <select
                                    className={inputClass}
                                    value={runtime.image_mode}
                                    onChange={(event) =>
                                        setRuntime({
                                            ...runtime,
                                            image_mode: event.target.value,
                                        })
                                    }
                                >
                                    <option value="use-upstream-image">
                                        Use image
                                    </option>
                                    <option value="build-from-source">
                                        Build source
                                    </option>
                                </select>
                            </label>
                            {runtime.image_mode === "use-upstream-image" ? (
                                <label className="md:col-span-2 text-xs text-slate-400">
                                    vLLM image
                                    <input
                                        className={inputClass}
                                        value={runtime.image}
                                        onChange={(event) =>
                                            setRuntime({
                                                ...runtime,
                                                image: event.target.value,
                                            })
                                        }
                                    />
                                </label>
                            ) : (
                                <label className="md:col-span-2 text-xs text-slate-400">
                                    Build image name
                                    <input
                                        className={inputClass}
                                        placeholder="registry.example.com/llm-d-xpu:dev"
                                        value={runtime.build_image_name}
                                        onChange={(event) =>
                                            setRuntime({
                                                ...runtime,
                                                build_image_name:
                                                    event.target.value,
                                            })
                                        }
                                    />
                                </label>
                            )}
                            {runtime.image_mode === "build-from-source" && (
                                <label className="md:col-span-3 text-xs text-slate-400">
                                    Build source URL
                                    <input
                                        className={inputClass}
                                        value={runtime.build_source_url}
                                        onChange={(event) =>
                                            setRuntime({
                                                ...runtime,
                                                build_source_url:
                                                    event.target.value,
                                            })
                                        }
                                    />
                                </label>
                            )}
                            <label className="text-xs text-slate-400">
                                HTTP proxy
                                <input
                                    className={inputClass}
                                    value={runtime.http_proxy}
                                    onChange={(event) =>
                                        setRuntime({
                                            ...runtime,
                                            http_proxy: event.target.value,
                                        })
                                    }
                                />
                            </label>
                            <label className="text-xs text-slate-400">
                                HTTPS proxy
                                <input
                                    className={inputClass}
                                    value={runtime.https_proxy}
                                    onChange={(event) =>
                                        setRuntime({
                                            ...runtime,
                                            https_proxy: event.target.value,
                                        })
                                    }
                                />
                            </label>
                            <label className="text-xs text-slate-400">
                                NO_PROXY
                                <input
                                    className={inputClass}
                                    value={runtime.no_proxy}
                                    onChange={(event) =>
                                        setRuntime({
                                            ...runtime,
                                            no_proxy: event.target.value,
                                        })
                                    }
                                />
                            </label>
                        </div>
                    </section>
                    <div className="flex justify-between">
                        <h2 className="text-sm font-semibold">Workloads</h2>
                        <button
                            type="button"
                            onClick={() =>
                                setWorkloads([
                                    ...workloads,
                                    newWorkload(
                                        `workload-${workloads.length + 1}`,
                                    ),
                                ])
                            }
                            className="inline-flex items-center gap-1 border border-slate-700 px-2 py-1 text-xs"
                        >
                            <Plus className="h-3.5 w-3.5" />
                            Add
                        </button>
                    </div>
                    {workloads.map((item, index) => (
                        <WorkloadEditor
                            key={index}
                            value={item}
                            index={index}
                            guides={resolvedSource?.guides || []}
                            onChange={(patch) => updateWorkload(index, patch)}
                            onRemove={
                                workloads.length > 1
                                    ? () =>
                                          setWorkloads(
                                              workloads.filter(
                                                  (_item, current) =>
                                                      current !== index,
                                              ),
                                          )
                                    : null
                            }
                        />
                    ))}
                    <div className="flex items-end justify-between border-t border-slate-800 pt-4">
                        <label className="text-xs text-slate-400">
                            Evaluation name
                            <input
                                className={inputClass}
                                value={name}
                                onChange={(event) =>
                                    setName(event.target.value)
                                }
                            />
                        </label>
                        <button
                            disabled={busy || !session || !resolvedSource}
                            className="inline-flex h-10 items-center gap-2 bg-cyan-500 px-4 text-sm font-semibold text-slate-950 disabled:opacity-40"
                        >
                            <Play className="h-4 w-4" />
                            Start evaluation
                        </button>
                    </div>
                </form>
                <aside className="space-y-3">
                    <div className="flex justify-between">
                        <h2 className="flex items-center gap-2 text-sm font-semibold">
                            <Activity className="h-4 w-4 text-emerald-300" />
                            Runs
                        </h2>
                        <button
                            onClick={() =>
                                loadRuns().catch((nextError) =>
                                    setError(nextError.message),
                                )
                            }
                        >
                            <RefreshCw className="h-4 w-4" />
                        </button>
                    </div>
                    {runs.map((run) => (
                        <div
                            key={run.id}
                            className="border border-slate-800 bg-slate-950/40 p-3"
                        >
                            <button
                                onClick={() =>
                                    onNavigate("optimization-evaluation-details", {
                                        evaluationId: run.id,
                                    })
                                }
                                className="w-full text-left"
                            >
                                <div className="flex gap-2">
                                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                        {run.name || run.model || run.id}
                                    </span>
                                    <span
                                        className={`border px-2 py-0.5 text-[10px] ${tone(run.status)}`}
                                    >
                                        {run.status}
                                    </span>
                                    <ChevronRight className="h-4 w-4" />
                                </div>
                                <p className="mt-2 truncate text-[10px] text-slate-600">
                                    {run.id}
                                </p>
                            </button>
                            <div className="mt-2 flex justify-end gap-1">
                                {["failed", "cancelled"].includes(run.status) &&
                                    run.cases && (
                                        <button
                                            title="Retry"
                                            onClick={() => action(run, "retry")}
                                        >
                                            <RotateCcw className="h-3.5 w-3.5" />
                                        </button>
                                    )}
                                {!terminalStatuses.has(run.status) && (
                                    <button
                                        title="Cancel"
                                        onClick={() => action(run, "cancel")}
                                    >
                                        <Square className="h-3.5 w-3.5" />
                                    </button>
                                )}
                                {terminalStatuses.has(run.status) && (
                                    <button
                                        title="Delete"
                                        onClick={() => action(run, "delete")}
                                    >
                                        <Trash2 className="h-3.5 w-3.5 text-red-300" />
                                    </button>
                                )}
                            </div>
                        </div>
                    ))}
                    {!runs.length && (
                        <p className="flex gap-2 py-8 text-sm text-slate-500">
                            <Clock3 className="h-4 w-4" />
                            No evaluations yet.
                        </p>
                    )}
                </aside>
            </div>
        </section>
    );
}
