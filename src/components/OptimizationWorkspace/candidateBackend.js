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

async function postCandidateApi(path, body) {
    const response = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(payload.error || `Candidate request failed (${response.status})`);
    }
    return payload;
}

export async function checkOptimalBenchSupport(workload, searchConfig) {
    return postCandidateApi('/api/candidate-support', { workload, searchConfig });
}

export async function searchOptimalBenchCandidates(workload, sourceIds, searchConfig, manualConfig) {
    const payload = await postCandidateApi('/api/candidate-search', { workload, sourceIds, searchConfig, manualConfig });
    return payload.candidates || [];
}
