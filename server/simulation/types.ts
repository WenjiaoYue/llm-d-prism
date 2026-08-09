// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

export type SimulationBackendName = 'aiperf' | 'trace-replayer';
export type SimulationScenarioName = 'chat' | 'api-calling' | 'coding';
export type TraceFormat = 'mooncake_trace' | 'bailian_trace' | 'baseten_trace';
export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface SimulationArtifact {
    kind: string;
    path: string;
    media_type: string;
}

export interface SimulationResult {
    run_id: string;
    backend: SimulationBackendName;
    backend_version: string | null;
    summary: Record<string, unknown>;
    artifacts: SimulationArtifact[];
    per_request: Record<string, unknown>[];
    backend_metrics: Record<string, unknown>;
    warnings: string[];
}

export interface SimulationTask {
    id: string;
    name: string;
    description: string;
    scenario: SimulationScenarioName;
    status: TaskStatus;
    endpoint_url: string;
    model_name: string;
    simulation: {
        backend: SimulationBackendName;
        backend_options: Record<string, unknown>;
        duration_seconds: number;
        num_requests: null;
        stream: boolean;
        warmup_enabled: false;
        grace_period_seconds: number;
    };
    prompt: {
        type: 'trace';
        dataset: {
            name?: string;
            scenario?: SimulationScenarioName;
            tokenizer: string | null;
        };
        trace: {
            path: string;
            format: TraceFormat;
            fixed_schedule: boolean;
            timeout_seconds: number;
            synthesis_speedup_ratio: number;
        };
    };
    task_dir: string;
    progress_percent: number;
    progress_message: string;
    logs: string[];
    result: SimulationResult | null;
    error_message: string | null;
    created_at: string;
    started_at: string | null;
    completed_at: string | null;
    owner_pid: number | null;
    owner_instance_id: string | null;
}

export class SimulationError extends Error {}
export class SimulationConfigurationError extends SimulationError {}
export class SimulationExecutionError extends SimulationError {}
export class SimulationResultParseError extends SimulationError {}
export class SimulationCancelledError extends SimulationError {}
