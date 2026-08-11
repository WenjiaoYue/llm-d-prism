#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
runtime_dir="$repo_root/var/evaluate-local"
python_bin="/root/wenxin/llm-d-benchmark/.venv/bin/python"

control_plane_port=8003
bff_port=3001
vite_port=5175

mkdir -p "$runtime_dir"

is_running() {
    local name=$1
    local pid_file="$runtime_dir/$name.pid"
    [[ -f "$pid_file" ]] && kill -0 "$(<"$pid_file")" 2>/dev/null
}

ensure_port_free() {
    local port=$1
    if ss -ltn "sport = :$port" | grep -q LISTEN; then
        echo "Port $port is already in use; refusing to start a duplicate service." >&2
        exit 1
    fi
}

start_process() {
    local name=$1
    shift
    if is_running "$name"; then
        echo "$name is already running (PID $(<"$runtime_dir/$name.pid"))."
        return
    fi
    rm -f "$runtime_dir/$name.pid"
    nohup "$@" >"$runtime_dir/$name.log" 2>&1 &
    echo $! >"$runtime_dir/$name.pid"
    echo "Started $name (PID $(<"$runtime_dir/$name.pid"))."
}

if [[ ! -x "$python_bin" ]]; then
    echo "Python environment not found: $python_bin" >&2
    exit 1
fi

if ! is_running control-plane; then ensure_port_free "$control_plane_port"; fi
if ! is_running bff; then ensure_port_free "$bff_port"; fi
if ! is_running vite; then ensure_port_free "$vite_port"; fi

export PYTHONPATH="$repo_root/src"
export LLM_D_BENCH_RUN_STORE_DIR="$repo_root/.llm_d_bench/run_store"
export LLM_D_BENCH_E2E_RETAIN_NAMESPACE_ON_FAILURE=false
export LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED=true
export LLM_D_BENCH_GUIDE_MANIFEST_ROOT=/root/wenxin
export LLM_D_BENCH_GUIDE_REGISTRY_FILE="$repo_root/deploy/e2e/optimized-baseline-xpu-registry.json"
export LLM_D_BENCH_HELM_PATH=/usr/local/bin/helm
export LLM_D_BENCH_INFERENCE_PERF_PROFILE_ROOT=/root/wenxin/llm-d-benchmark/workload/profiles/inference-perf
export LLM_D_BENCH_KUBECTL_PATH=/usr/local/bin/kubectl
export LLM_D_BENCH_KUBECTL_TIMEOUT_SECONDS=300
export LLM_D_BENCH_LLMD_BENCHMARK_ROOT=/root/wenxin/llm-d-benchmark
export LLM_D_BENCH_LLMD_BENCHMARK_VERSION=0.7.0
export LLM_D_BENCH_NAMESPACE_PREFIX=llm-d-bench-
export LLM_D_BENCH_READINESS_TIMEOUT_SECONDS=900
export LLM_D_BENCH_BENCHMARK_TIMEOUT_SECONDS=900

cd "$repo_root"
start_process control-plane "$python_bin" -m uvicorn llm_d_bench.api.main:app --host 127.0.0.1 --port "$control_plane_port"
start_process bff env PORT="$bff_port" LLM_D_BENCH_URL="http://127.0.0.1:$control_plane_port" ./node_modules/.bin/tsx server/server.js
start_process vite env VITE_API_PROXY_TARGET="http://127.0.0.1:$bff_port" VITE_OPTIMIZATION_NAV=true ./node_modules/.bin/vite --host 0.0.0.0 --port "$vite_port"

echo "Evaluate UI: http://localhost:$vite_port/?view=optimization-evaluate"
echo "Logs and PID files: $runtime_dir"