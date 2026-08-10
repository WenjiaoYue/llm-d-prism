#!/usr/bin/env bash
set -euo pipefail

repo_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
runtime_dir="$repo_root/var/evaluate-local"

for name in vite bff control-plane; do
    pid_file="$runtime_dir/$name.pid"
    if [[ ! -f "$pid_file" ]]; then
        continue
    fi
    pid=$(<"$pid_file")
    if kill -0 "$pid" 2>/dev/null; then
        kill "$pid"
        echo "Stopped $name (PID $pid)."
    fi
    rm -f "$pid_file"
done