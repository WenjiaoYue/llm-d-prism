# Evaluate UI Design — P/D Disaggregation

> Scope: redesign the existing **Evaluate** workflow for the llm-d `pd-disaggregation` guide, from task creation through deployment, functional validation, benchmark execution, bottleneck analysis, and final report generation.
>
> Assumption: **Cluster is configured on a separate Cluster page.** Evaluate reads the selected cluster's hardware, network, Kubernetes, gateway, and monitoring capabilities. It does not ask the user to configure the cluster again.
>
> Current-guide basis: llm-d `main`, reviewed 2026-09-06. The reference NVIDIA/vLLM path deploys `openai/gpt-oss-120b` with 8 Prefill replicas at TP=1 and 2 Decode replicas at TP=4, using NIXL/UCX for KV transfer. The router uses an always-disaggregate decider, independent Prefill/Decode scheduling profiles, Prefill-side token-load scheduling, and Decode-side active-request scheduling.

---

# 1. Product goal

The Evaluate experience must answer seven questions in order:

1. **Should this workload use P/D disaggregation at all?** — model size, ISL/OSL geometry, latency objective, accelerator count, and network capability.
2. **How should accelerator capacity be divided between Prefill and Decode?** — P replicas, D replicas, per-side tensor parallelism, and total accelerator budget.
3. **Can KV move between the two pools correctly and fast enough?** — connector, transport, block compatibility, peer discovery, RDMA/TCP capability, transfer health.
4. **Is llm-d actually splitting requests into Prefill and Decode phases?** — EPP P/D decision evidence and role-correct endpoint selection.
5. **Does separation remove Prefill interference from Decode?** — Decode ITL/TPOT tail should remain stable while long or bursty Prefills arrive.
6. **Does the topology improve useful capacity under an SLO?** — goodput, output throughput, stable request rate, and accelerator efficiency at acceptable TTFT + ITL.
7. **Can the final report explain both the benefit and the cost?** — P/D may improve ITL and E2E while increasing TTFT if Prefill is deliberately allocated less capacity.

The UI should tell one causal story:

```text
Incoming request
      ↓
llm-d Router decides P/D path
      ↓
Prefill pool
compute-bound prompt processing
      ↓
KV cache produced
      ↓
NIXL / supported KV-transfer backend
      ↓
KV transferred to Decode worker
      ↓
Decode pool
memory-bandwidth / latency-sensitive generation
      ↓
Prefill work no longer blocks Decode scheduling
      ↓
Decode ITL / TPOT becomes more stable
      ↓
P and D resources can be tuned independently
      ↓
Higher SLO-constrained goodput / throughput
for workloads where disaggregation is appropriate
```

A P/D benchmark is incomplete if it only reports throughput or E2E latency. It must prove that **phase separation is active, KV transfer is healthy, and Decode interference is reduced**.

---

# 2. What P/D Disaggregation is

P/D Disaggregation separates the two fundamentally different phases of autoregressive LLM inference:

```text
Prefill
- consumes the input prompt
- usually compute intensive
- short-lived but can be very large for long ISL

Decode
- produces output tokens iteratively
- latency sensitive
- KV-resident for the generation lifetime
- often memory-bandwidth / KV-capacity constrained
```

Instead of forcing every model replica to perform both phases, llm-d routes the phases to specialized pools:

```text
                    ┌───────────────┐
Request ── Router ─▶│ Prefill Pool  │
                    └───────┬───────┘
                            │ KV transfer
                            ▼
                    ┌───────────────┐
                    │ Decode Pool   │
                    └───────┬───────┘
                            ▼
                         Response
```

The central product value is not simply "more replicas". It is:

> **phase isolation + independent resource tuning + specialized parallelism.**

The benchmark and report should therefore organize the evidence around:

> **P/D split → KV handoff → interference isolation → independent pool balance → SLO goodput.**

---

# 3. What should NOT be used as the main PD value story

The following can be useful secondary signals, but they do not by themselves prove P/D value:

- generic GPU utilization,
- generic request throughput,
- a single average E2E latency,
- pod readiness,
- successful inference,
- cache hit rate alone,
- one low-load benchmark,
- one fixed P:D ratio.

The report must distinguish **Prefill-side behavior** from **Decode-side behavior**.

For PD, a much stronger question is:

```text
When long Prefill work arrives,
does Decode latency remain stable?
```

That is the direct evidence that the two phases have been successfully isolated.

---

# 4. Current guide reference implementation

The product should understand the current guide's reference topology, but treat it as a **guide-tested preset**, not as a universal optimum.

## 4.1 Reference model and GPU topology

```text
Model: openai/gpt-oss-120b

Prefill
  replicas: 8
  TP:       1
  GPUs:     8 total

Decode
  replicas: 2
  TP:       4
  GPUs:     8 total

Total GPU budget: 16
```

This is deliberately heterogeneous:

```text
many narrow Prefill workers
          +
fewer wide Decode workers
```

The UI should visualize this immediately rather than presenting the user with two unrelated replica forms.

## 4.2 Reference vLLM role configuration

Both reference pools use:

```text
--block-size=128
--kv-transfer-config ... NixlConnector ... UCX ...
```

The current vLLM configuration uses NIXL as the default transfer connector and enables the side-channel host from the Pod IP.

The user should not have to type the full JSON blob. Evaluate stores semantic settings and renders the runtime-specific connector configuration.

## 4.3 Current router pipeline

The current router configuration contains:

```text
always-disagg-pd-decider
        ↓
disagg-profile-handler
        ↓
Prefill / Decode role filters
        ↓
independent scheduling profiles
```

Prefill scheduling currently composes:

```text
prefill-filter
  → prefix-cache-affinity-filter
  → token-load-scorer
  → max-score-picker
```

Decode scheduling currently composes:

```text
decode-filter
  → active-request-scorer
  → max-score-picker
```

Important product interpretation:

- **P/D separation is the feature being evaluated.**
- Prefix affinity is a composable Prefill scheduling optimization in the current guide, not the definition of P/D.
- For a strict PD-isolation benchmark, keep non-PD routing behavior controlled between comparable arms wherever the serving topology allows it.

## 4.4 Reference router calibration

The current guide stores a calibrated reference:

```text
peakPrefillThroughput: 33821
```

It was measured on the reference fleet and should **not** be blindly reused for another accelerator, model, image, chunking configuration, or network path.

Evaluate should support:

```text
[Auto Calibrate]  Recommended
[Use Guide Value] Guide reproduction only
[Custom]          Advanced
```

## 4.5 Current EPP replica constraint

The reference values use one EPP replica because the in-flight token accounting used by the current scheduling path is local to each EPP process.

The UI should therefore treat EPP replication as an advanced compatibility constraint, not a normal scaling knob.

---

# 5. Supported architecture dimensions that the product must model

The guide supports multiple implementation paths. The UI should represent them semantically and resolve concrete manifests in the backend.

## Accelerator families

- NVIDIA GPU
- Google TPU
- AMD GPU
- Intel XPU
- Intel XPU with RDMA path

## Runtime families

- vLLM
- SGLang on supported NVIDIA paths

## KV transfer choices

### NIXL

Default P/D transfer path for the main vLLM deployment.

Transport capability may include:

- RDMA-capable UCX path,
- TCP fallback where supported.

High-bandwidth networking should be treated as strongly recommended for production PD evaluation.

### MooncakeConnector

Alternative point-to-point transfer backend on supported RDMA infrastructure.

Important compatibility rule:

```text
Prefill TP == Decode TP
```

for the currently documented MooncakeConnector path.

Do not let the user create an invalid heterogeneous-TP Mooncake experiment.

---

# 6. The most important experiment-design change

The current upstream comparison is useful for demonstrating production-stack value, but a single:

```text
Aggregated service
      vs
Tuned P/D deployment
```

comparison changes several things at once:

- phase separation,
- P:D accelerator allocation,
- number of model instances,
- heterogeneous TP,
- routing behavior,
- KV-transfer path.

That is excellent for a top-line production result, but not ideal for isolating *why* P/D helps.

For `Full Evaluation`, Evaluate should support three controlled arms.

## Arm A — Aggregated Resource-Parity Baseline

```text
All workers perform Prefill + Decode
Same total accelerator budget
Same model
Same runtime/image
Same workload
No inter-pool KV transfer
```

Purpose:

> Establish what the same accelerator budget delivers without phase separation.

## Arm B — Symmetric P/D

Example conceptual topology:

```text
Prefill TP1 pool + Decode TP1 pool
same total accelerator budget
```

Purpose:

> Isolate the value of separating the phases while minimizing parallelism-topology differences.

This arm is optional when the runtime/hardware path cannot support a clean symmetric comparison.

## Arm C — Tuned Heterogeneous P/D

Example guide-style topology:

```text
8 × Prefill TP1
2 × Decode TP4
same 16-GPU budget
```

Purpose:

> Measure the additional value of independently tuning P and D parallelism and P:D capacity.

## Interpretation

```text
Arm A → Arm B
Phase separation / interference-isolation value

Arm B → Arm C
Independent specialization + topology tuning value

Arm A → Arm C
Maximum production value of the tuned PD stack
```

This is the strongest way to demonstrate P/D without hiding which part of the improvement came from disaggregation versus topology tuning.

---

# 7. Keep the existing Evaluate landing page

The top level should remain a task list / task-history surface:

```text
Evaluate
 ├─ PD Task A
 ├─ PD Task B
 ├─ PD Task C
 └─ [New Task]
```

Do not turn the landing page into the full PD configuration experience.

## Recommended task-card fields

| Field | Example | Purpose |
|---|---|---|
| Task name | `H200 gpt-oss-120b PD Full Eval` | Human identifier |
| Status | `Ready / Benchmarking / Completed / Failed` | Lifecycle |
| Model | `openai/gpt-oss-120b` | Context |
| Runtime | `vLLM` | Runtime |
| Hardware | `16× H200` | Resource context |
| PD topology | `8P×TP1 / 2D×TP4` | Most important config |
| Transfer | `NIXL · UCX/RDMA` | Handoff path |
| Workload | `5k ISL / 250 OSL · Load Sweep` | Evaluation context |
| Headline | `ITL P95 -72% · Goodput +35%` | Result after completion |
| Created / Updated | timestamp | History |

## Card actions

- Open
- Clone
- Rerun benchmark
- Retune P:D ratio
- Generate / View Report
- Delete

Do not expose raw Kubernetes objects on the landing page.

---

# 8. New Task should be a full-page wizard

Use four steps:

```text
1. Recommendation & Goal
        ↓
2. Candidate P/D Configuration
        ↓
3. Benchmark Plan
        ↓
4. Review & Create
```

A sticky right-side **PD Experiment Summary** remains visible.

Example:

```text
Cluster     16× H200 · RDMA ✓
Model       gpt-oss-120b
Candidate   8P TP1 / 2D TP4
Transfer    NIXL / UCX
Comparison  Aggregated → Symmetric PD → Tuned PD
Workload    Long-input Full Evaluation
```

Deployment and benchmark execution happen after task creation on the task detail page.

---

# 9. Recommendation engine

Recommendation should be deterministic and explainable.

## Inputs read from Cluster

```text
cluster.id
cluster.provider
cluster.kubernetesVersion
cluster.nodes[]
cluster.accelerator.vendor
cluster.accelerator.model
cluster.accelerator.count
cluster.accelerator.resourceName
cluster.hostCpu
cluster.hostMemory
cluster.network.rdmaAvailable
cluster.network.roceAvailable
cluster.network.infinibandAvailable
cluster.network.efaAvailable
cluster.network.estimatedBandwidth
cluster.network.deviceResources[]
cluster.gatewayProviders[]
cluster.monitoringAvailable
cluster.labels / topology / node domains
```

Evaluate does not reconfigure these resources.

## Workload inputs used by recommendation

```text
model
expected ISL
expected OSL
ISL:OSL ratio
request-rate target
TTFT SLO
ITL / TPOT SLO
throughput priority
interactivity priority
```

## Recommendation logic

```text
Cluster capability
 + runtime compatibility
 + model profile
 + workload geometry
 + latency objective
 + transfer capability
 + guide-tested presets
          ↓
Recommended P/D topology
 + transfer backend
 + routing preset
 + benchmark preset
 + reasons
 + warnings
```

## High-level rules

P/D should be recommended more strongly when:

- model is medium/large,
- inputs are long,
- Prefill is capable of disturbing Decode latency,
- Decode interactivity matters,
- enough accelerators exist to form useful independent pools,
- KV-transfer network is healthy.

P/D should be recommended less strongly when:

- prompts and outputs are both short,
- accelerator count is too small to split effectively,
- transfer overhead is comparable to the compute saved/isolated,
- network is slow or unstable,
- low-load TTFT is the only objective.

---

# 10. Step 1 — Recommendation & Goal

## Read-only environment summary

```text
Current Cluster
16× NVIDIA H200
RDMA / RoCE ✓
Prometheus ✓
Gateway: GKE

PD suitability: High
Reason: large model + long-input profile + high-bandwidth interconnect
```

## User inputs

| Field | Control | Required | Notes |
|---|---|---:|---|
| Task name | text | Yes | Auto suggested |
| Evaluation template | cards | Yes | P/D Disaggregation |
| Goal | cards | Yes | Full / Guide Reproduction / Interactivity / Throughput / Custom |
| Workload intent | cards | Yes | Long-context / Chat / Batch / Custom |

## Goal presets

### Full Evaluation — recommended

Runs:

1. deployment validation,
2. P/D functional validation,
3. low-rate latency characterization,
4. Prefill-interference test,
5. saturation/load sweep,
6. workload geometry sweep,
7. P:D ratio tuning,
8. final report.

### Guide Reproduction

Uses the current guide-shaped deployment and workload profiles.

### Interactivity

Prioritizes:

- ITL,
- TPOT,
- jitter/tail,
- Decode interference stability.

### Throughput

Prioritizes:

- SLO goodput,
- tokens/s,
- requests/s,
- maximum stable load,
- GPU efficiency.

### Custom

Unlocks all advanced benchmark fields.

## Backend output

```yaml
recommendation:
  pdSuitability: high
  candidate:
    prefill:
      replicas: 8
      tensorParallel: 1
    decode:
      replicas: 2
      tensorParallel: 4
  transfer:
    backend: nixl
    transport: auto-rdma
  reasons:
    - Long-input workload is expected to create Prefill/Decode interference
    - Cluster has sufficient accelerators for independent pools
    - High-bandwidth network is available for KV transfer
  warnings: []
```

---

# 11. Step 2 — Model & Runtime section

The user configures the candidate topology semantically.

## Fields

| Field | UI | Default source | Backend mapping |
|---|---|---|---|
| Model | searchable select | recommendation | model server + benchmark |
| Runtime | segmented | recommendation | vLLM / SGLang path |
| Image | default/custom | guide | container image |
| Precision / quantization | select if supported | model profile | runtime args |
| Max model length | Advanced | runtime/model | runtime args |
| Block size | Advanced | guide/runtime | both P/D runtime configs |
| Extra runtime args | Advanced editor | empty | role-specific args |

## Validation

- model fits the selected P and D parallelism,
- image contains the selected connector/runtime support,
- block settings are compatible across the P/D path,
- extra args do not override generated role or transfer settings inconsistently.

---

# 12. Step 2 — P/D Topology section

This is the most important configuration surface.

Do not show Prefill and Decode as two unrelated Kubernetes Deployment forms.

Show a resource planner.

```text
Accelerator Budget: 16 / 16 used

Prefill Pool
8 replicas × TP1 = 8 GPUs
████████████████ 50%

Decode Pool
2 replicas × TP4 = 8 GPUs
████████████████ 50%
```

## User-facing fields

### Prefill

- replicas,
- tensor parallel size,
- optional advanced placement policy,
- optional advanced runtime overrides.

### Decode

- replicas,
- tensor parallel size,
- optional advanced placement policy,
- optional advanced runtime overrides.

## Derived fields

```text
P GPUs = P replicas × P TP
D GPUs = D replicas × D TP
Total = P GPUs + D GPUs
P:D GPU ratio
P:D replica ratio
model instance count
unused accelerator headroom
```

## Example

```text
P replicas     8
P TP           1
D replicas     2
D TP           4

P GPUs         8
D GPUs         8
Total GPUs    16
P:D GPU       1:1
P:D replicas  4:1
```

These two ratios must not be conflated.

`4:1 replicas` does not mean `4:1 accelerator capacity` in a heterogeneous-TP deployment.

## Validation

```text
P replicas × P TP
+ D replicas × D TP
<= allocatable accelerators reserved for the task
```

Also validate model-specific TP constraints and connector-specific P/D TP compatibility.

---

# 13. Step 2 — P/D topology recommendation UX

The UI should answer:

> Why did the system choose this P:D split?

Example explainer:

```text
Recommended topology
8 Prefill TP1 / 2 Decode TP4

Why
• Long input makes Prefill compute heavy
• Decode has longer request residency
• Wide Decode TP reduces model-copy count and increases per-instance KV headroom
• 16-GPU budget is fully utilized
• NIXL supports this heterogeneous-TP direction on the selected path
```

Allow:

```text
[Use Recommendation]
[Try Balanced]
[Optimize for TTFT]
[Optimize for ITL]
[Custom]
```

These buttons adjust the semantic topology and show the resulting resource split before deployment.

---

# 14. Step 2 — KV Transfer section

Every successful P/D request depends on KV handoff.

Therefore KV transfer is not an implementation detail hidden from the experiment summary.

## User-facing fields

| Field | UI | Default |
|---|---|---|
| KV transfer backend | select | NIXL |
| Transport | Auto / RDMA / TCP when supported | Auto |
| Network profile | read-only derived | cluster |
| Transfer validation | auto enabled | On |

### NIXL

Backend renders the appropriate runtime transfer configuration and peer-discovery/side-channel settings.

### MooncakeConnector

Only show when the current runtime/image/infrastructure path supports it.

Compatibility UI example:

```text
MooncakeConnector
Requires P TP == D TP
Current topology: P TP1 / D TP4   ✕ incompatible

[Change topology to TP1 / TP1]
```

## Advanced fields

- backend-specific protocol,
- connector timeout,
- bootstrap port,
- network device/resource selector,
- connector environment variables,
- transport-specific tuning knobs.

Do not expose these by default.

---

# 15. Step 2 — Networking section

Networking should mostly be read-only because Cluster is already configured.

Show:

```text
KV Transfer Network
RDMA available      ✓
RoCE / IB           RoCE
Device resource     resolved
Cross-node path     ✓
Estimated BW        cluster metadata / unknown
```

Warnings:

```text
△ High-bandwidth KV transfer is unavailable.
The deployment can use a supported fallback path, but transfer overhead may dominate and reduce PD benefit.
```

For a production-value benchmark, record:

- P/D co-location or cross-node placement,
- network fabric,
- transport path,
- observed transfer throughput when available.

---

# 16. Step 2 — Router section

## User-facing topology

```text
Routing Mode
● Standalone EPP
○ Gateway
```

When Gateway is selected, show only the supported provider selector.

## PD policy

Default:

```text
P/D Policy
Always Disaggregate       Recommended for guide evaluation
```

Advanced policies may be added only when supported by the deployed router version.

## Resolved router pipeline

Show a compact read-only diagram:

```text
Request
  ↓
P/D Decider
  ↓
┌───────────────┬───────────────┐
│ Prefill path  │ Decode path   │
│ role filter   │ role filter   │
│ token load    │ active req    │
└───────────────┴───────────────┘
```

If the current preset includes Prefill prefix affinity, show it as a secondary scheduling badge:

```text
Prefill scheduling: Prefix Affinity + Token Load
```

Do not make the user manually assemble plugin YAML in the primary UI.

## Advanced router parameters

- calibrated peak Prefill throughput,
- max prefix tokens to match when relevant,
- plugin overrides,
- EPP replica count with compatibility warning.

---

# 17. Step 2 — Calibration

The Prefill token-load path depends on a realistic Prefill throughput ceiling.

Expose:

```text
Prefill Throughput Calibration
● Auto Calibrate
○ Guide Reference
○ Custom
```

## Auto Calibrate backend flow

```text
Deploy temporary / candidate Prefill path
        ↓
run calibration workload
        ↓
measure operational Prefill throughput
        ↓
store calibration artifact
        ↓
render router config
```

## Output

```yaml
calibration:
  metric: peakPrefillThroughput
  value: <measured>
  model: <model>
  accelerator: <hardware>
  runtimeImage: <digest>
  transferPathIncluded: true|false
  measuredAt: <timestamp>
```

The report must state whether the value was measured or copied from a guide preset.

---

# 18. Step 2 — Observability

PD evaluation requires phase-separated evidence.

Observability should therefore be enabled by the template by default.

```text
Evidence Collection
✓ Benchmark request metrics
✓ Router / EPP metrics
✓ Prefill pool metrics
✓ Decode pool metrics
✓ KV-transfer evidence where exposed
✓ Accelerator/resource metrics
✓ Logs for role / transfer validation
```

The UI may allow optional sources to be disabled under Advanced, but must mark resulting evidence gaps.

---

# 19. Automatic baseline derivation

Do not make the user independently build every baseline from scratch.

The candidate is the user-selected P/D topology.

The backend should derive comparison arms from it while locking experimental parity.

## Locked fields

- accelerator type,
- total accelerator budget,
- model,
- runtime/image,
- precision,
- workload,
- request arrival process,
- input/output distributions,
- benchmark duration,
- seed,
- client concurrency policy,
- SLO definition,
- measurement windows.

## Arm differences panel

```text
Experiment Arms

A Aggregated
  16-GPU budget
  P+D colocated in each serving worker
  no inter-pool KV transfer

B Symmetric PD
  separate P and D pools
  same-side TP where supported

C Tuned PD
  8P×TP1 + 2D×TP4
  NIXL / RDMA
```

The user should see differences, not three giant manifests.

---

# 20. Important baseline rule — resource parity

The top-line PD comparison is only credible if resource allocation is explicit.

The report must include:

```text
Total accelerators per arm
Total accelerator-seconds
P accelerator count
D accelerator count
TP per role
Replica count per role
```

If two arms do not use the same hardware budget, label the comparison:

```text
NOT RESOURCE-PARITY
```

and avoid presenting raw throughput delta as pure architectural benefit.

---

# 21. Step 3 — Benchmark Plan

Recommended presets:

```text
● Full PD Evaluation
○ Guide Reproduction
○ Low-Rate Latency
○ Prefill Interference
○ Saturation / Goodput
○ P:D Ratio Sweep
○ Network / KV Transfer
○ Custom
```

## Full PD Evaluation

Backend orchestrates:

```text
Phase A  Functional Validation
Phase B  Low-Rate Latency
Phase C  Prefill Interference Isolation
Phase D  Saturation / Load Sweep
Phase E  ISL:OSL Geometry Sweep
Phase F  P:D Ratio / Parallelism Sweep
Phase G  Optional Transfer-Path Sweep
```

Not every user needs every phase, but this is the most complete evaluation.

---

# 22. Current guide workload presets

The current guide has two useful named profiles that should be importable rather than manually recreated.

## Guide Saturation

Reference shape:

```text
arrival: constant
rate: 45 req/s
workers: 45
worker max concurrency: 100
duration: 120 s
input: 5000 tokens
output: 250 tokens
ISL:OSL = 20:1
```

This is explicitly a long-input-heavy workload intended to exercise P/D under load.

## Guide Low Rate

Reference intent:

```text
rate: 1
num_workers: 100
```

Use this for low-load latency characterization, not for proving saturation benefit.

The UI should expose these as named presets.

---

# 23. Advanced workload fields

Keep under **Advanced Workload**.

| Field | Why it matters for PD |
|---|---|
| Input token distribution | Drives Prefill compute |
| Output token distribution | Drives Decode residency |
| ISL:OSL ratio | Fundamental PD suitability signal |
| Request rate | Saturation pressure |
| Arrival pattern | Bursty Prefill interference |
| Workers | Client load generation |
| Client concurrency | Queue pressure |
| Duration | Statistical confidence |
| Warmup | Stable measurement |
| Seed | Reproducibility |
| Streaming | ITL/TTFT interpretation |
| Repeats | Variance/confidence |

Do not hide ISL and OSL behind a generic "prompt length" label. Their ratio is central to P/D behavior.

---

# 24. Recommended ISL:OSL geometry sweep

A single 20:1 workload is not enough to tell the user when PD is worthwhile.

A `Full Evaluation` should include a small workload geometry matrix.

Example profiles:

```text
Short / Short       200 ISL / 200 OSL
Medium / Short     2000 ISL / 200 OSL
Guide Long / Short 5000 ISL / 250 OSL
Long / Medium     10000 ISL / 1000 OSL
```

These are evaluation profiles, not universal production defaults.

## Why include a Short/Short negative control

If PD does not help — or is slightly worse — on a workload where transfer overhead and phase isolation have little value, that makes the report more credible.

The result should identify a **PD benefit region**, not claim that disaggregation is always better.

---

# 25. Recommended Prefill-interference benchmark

This should be one of the signature PD tests.

Goal:

> Prove that Decode token generation remains interactive while new long Prefill requests arrive.

## Workload concept

```text
Steady decode-heavy background traffic
               +
periodic bursts of long-input requests
```

Measure:

- ITL/TPOT before the Prefill burst,
- ITL/TPOT during the burst,
- ITL/TPOT after the burst,
- TTFT for the newly arriving long prompts,
- queue depth / running requests per pool.

## Headline derived metric

```text
Decode Interference Penalty
= ITL_P95(during prefill burst)
  / ITL_P95(steady-state)
```

or report the absolute/percentage delta.

Expected interpretation:

```text
Aggregated: Prefill burst → Decode ITL tail spikes
PD:         Prefill burst → Decode ITL remains much more stable
```

This is more directly tied to P/D architecture than generic average latency.

---

# 26. P:D ratio sweep

A fixed P:D ratio cannot demonstrate the operational flexibility of P/D.

For a fixed accelerator budget, evaluate several feasible splits.

Example conceptual sweep:

```text
More-Prefill  → lower TTFT, risk Decode bottleneck
Balanced      → balanced TTFT / ITL
More-Decode   → stronger ITL / Decode capacity, risk Prefill queue
```

The exact replicas and TP must be generated from hardware/model constraints.

## Result visualization

Use a **P:D Pareto chart**:

```text
X = TTFT P95
Y = ITL P95
bubble size = output tokens/s or SLO goodput
```

A second chart can show:

```text
X = % accelerator budget assigned to Prefill
Y = SLO goodput
```

The best topology is often the one on the SLO Pareto frontier, not the one with the lowest single metric.

---

# 27. SLO definition

P/D has an inherent TTFT vs Decode-interactivity trade-off.

Therefore Maximum Stable Request Rate should not use only success rate.

Recommended default definition:

```text
Highest offered request rate where:
1. success rate >= configured minimum,
2. TTFT P95/P99 <= configured threshold,
3. ITL or TPOT P95/P99 <= configured threshold,
4. queue does not show sustained unbounded growth,
5. transfer failures remain below configured tolerance.
```

Store the exact thresholds in run metadata.

## SLO Goodput

Define:

```text
SLO Goodput = requests/sec that complete successfully
              AND satisfy TTFT SLO
              AND satisfy ITL/TPOT SLO
```

This should be a primary PD KPI.

Why:

A configuration that produces more raw tokens but violates interactivity is not necessarily better.

---

# 28. Step 4 — Review & Create

## Experiment summary

```text
Environment
16× H200 · RDMA/RoCE

Serving
openai/gpt-oss-120b · vLLM

Candidate
Prefill: 8 × TP1
Decode:  2 × TP4

Transfer
NIXL · UCX / RDMA

Routing
Always P/D · role-aware scheduling

Benchmark
Full PD Evaluation
Guide profile + interference + load + P:D sweep

Comparison
Aggregated → Symmetric PD → Tuned PD
```

## Precheck preview

```text
✓ Model supported
✓ Accelerator budget valid
✓ P/D role topology valid
✓ KV connector supported
✓ Heterogeneous TP supported on selected connector path
✓ Network path available
✓ Monitoring available
✓ Baseline resource parity possible
△ Prefill throughput calibration required
```

## Actions

```text
[Back]
[Save Draft]
[Create & Deploy]
```

---

# 29. Task lifecycle

```text
Draft
Prechecking
Calibrating        optional
Deploying
Validating
Ready
Benchmarking
Analyzing
Completed
Failed
```

Recommended tabs:

```text
Overview | Deployment | Benchmark | Results | Report
```

---

# 30. Task Detail — Overview

Show:

## Configuration

- cluster snapshot,
- model/runtime,
- P/D topology,
- transfer backend/path,
- routing topology,
- benchmark preset.

## Lifecycle

```text
Config ✓ → Deploy ✓ → Validate ✓ → Benchmark ● → Analyze ○ → Report ○
```

## Completed headline KPIs

- SLO Goodput delta,
- ITL P95/P99 delta,
- TTFT P95/P99 delta,
- output tokens/s delta,
- maximum stable request rate,
- Decode interference penalty,
- transfer success rate,
- GPU efficiency.

The Overview should not contain every chart.

---

# 31. Deployment precheck

No additional user input is required.

## Cluster checks

- Kubernetes API reachable,
- sufficient accelerators,
- accelerator resource names resolved,
- nodes satisfy placement constraints,
- namespace can be used,
- required CRDs present,
- model secret exists,
- runtime image path resolvable where feasible.

## PD-specific checks

- Prefill accelerator requirement valid,
- Decode accelerator requirement valid,
- total accelerator budget valid,
- connector supported by runtime image,
- P/D TP ratio compatible with connector,
- block settings compatible,
- transfer peer discovery can be configured,
- required network resources exist,
- router PD plugins supported,
- EPP replica constraints satisfied,
- monitoring targets available.

## UI

```text
PD Preflight
✓ 16 accelerators allocatable
✓ Prefill pool: 8 × TP1
✓ Decode pool: 2 × TP4
✓ NIXL available
✓ RDMA path available
✓ Router P/D profile valid
✓ Monitoring available
7 / 7 passed
```

---

# 32. Deployment backend state machine

```text
PRECHECK
   ↓
CALIBRATING                optional
   ↓
ROUTER_DEPLOYING
   ↓
PREFILL_DEPLOYING
   ↓
DECODE_DEPLOYING
   ↓
PREFILL_READY
   ↓
DECODE_READY
   ↓
TRANSFER_PATH_VALIDATING
   ↓
MONITORING_READY
   ↓
PD_FUNCTIONAL_VALIDATING
   ↓
READY
```

Do not collapse Prefill and Decode into one generic `Model Server Loading` stage.

---

# 33. Deployment page UI

Use a role-aware progress timeline:

```text
Router             ✓
Prefill Pool       ✓  8/8 ready
Decode Pool        ✓  2/2 ready
KV Transfer        ●  validating peers
Monitoring         ✓
P/D Validation     ○
```

Runtime facts:

```text
Prefill GPUs       8
Decode GPUs        8
Transfer           NIXL / UCX
Endpoint           pending / ready
P/D decisions      waiting for validation
```

Expandable:

- View Prefill Logs
- View Decode Logs
- View Router Logs
- View Transfer Diagnostics
- View Kubernetes Resources
- View Generated YAML
- Download Resolved Config

---

# 34. Validation — Level 1: Infrastructure readiness

Check:

- Router/EPP Ready,
- Prefill pods Ready,
- Decode pods Ready,
- Services ready,
- Gateway/HTTPRoute ready if applicable,
- monitoring scrapeable,
- endpoint resolvable.

This only proves infrastructure readiness.

---

# 35. Validation — Level 2: Role correctness

The backend must prove the serving endpoints are labeled and discoverable by role.

Validate:

```text
Prefill endpoints > 0
Decode endpoints  > 0
No role ambiguity
Selected model matches on both pools
```

UI:

```text
Role Discovery
✓ 8 Prefill endpoints
✓ 2 Decode endpoints
✓ Model matched
```

---

# 36. Validation — Level 3: Router P/D decision

Send controlled requests and inspect router evidence.

Pass criteria:

- EPP sees the request,
- P/D decider selects disaggregation,
- Prefill profile chooses a Prefill endpoint,
- Decode profile chooses a Decode endpoint,
- no unintended fallback to aggregated serving.

Current guide evidence includes the P/D decision counter:

```text
llm_d_epp_pd_decision_total
```

UI:

```text
Routing
✓ P/D decision observed
✓ Prefill endpoint selected
✓ Decode endpoint selected
P/D split ratio: healthy
```

---

# 37. Validation — Level 4: KV transfer functionality

A request reaching both pools does not prove KV was successfully handed off.

Validate transfer evidence from connector/runtime logs and metrics when available.

Pass criteria should include:

- Prefill produces transferable KV,
- Decode establishes transfer/peer relationship,
- transfer completes,
- generation continues on Decode,
- no connector timeout/error,
- no obvious fallback recomputation path when the runtime exposes that evidence.

Record:

- backend,
- transport,
- peer endpoints,
- transfer errors,
- observed transfer timing/bytes if exposed.

UI:

```text
KV Handoff
✓ Connector initialized
✓ Prefill → Decode handoff observed
✓ Decode consumed transferred state
✓ No transfer error
```

---

# 38. Validation — Level 5: Inference smoke test

Send an OpenAI-compatible completion request through the resolved endpoint.

Pass:

- HTTP success,
- model matches,
- valid output,
- TTFT observed,
- token streaming/response completes,
- corresponding P/D evidence exists.

UI:

```text
Inference
✓ API reachable
✓ Completion successful
✓ P/D path confirmed
TTFT  ...
E2E   ...
```

---

# 39. Validation — Level 6: Observability completeness

Required for a full benchmark report:

```text
Router metrics       ✓
Prefill metrics      ✓
Decode metrics       ✓
Benchmark metrics    ✓
Resource metrics     ✓
Transfer evidence    ✓ / partial / unavailable
```

If transfer internals are not exposed by a given connector/runtime version, the report should say that clearly instead of inventing a transfer-latency number.

---

# 40. Benchmark eligibility

The task becomes **Benchmark Ready** only after required checks pass.

```text
PD Benchmark Ready
Role separation verified
KV handoff verified
Inference verified
Metrics available
```

If only generic inference works but P/D decision/transfer evidence is missing:

```text
NOT READY FOR PD CLAIMS
```

---

# 41. Benchmark execution architecture

The benchmark begins from the saved deployment/task IDs.

Backend resolves:

```text
namespace
endpoint URL
gateway class
model
runtime
candidate topology
comparison arms
benchmark workload
monitoring sources
```

Then:

```text
Resolve experiment arms
        ↓
render workload
        ↓
prepare benchmark workspace
        ↓
deploy/run llmdbenchmark harness
        ↓
run inference-perf
        ↓
scrape Router + Prefill + Decode metrics
        ↓
collect transfer evidence/logs
        ↓
collect raw results
        ↓
normalize role-aware metrics
        ↓
validate experiment parity
        ↓
compute derived PD metrics
        ↓
generate report model
```

---

# 42. Benchmark live UI

Keep live UI concise.

## Header

```text
Arm                  Tuned PD
Stage                45 req/s
Completed            3120 / 5400
Success              100%
Prefill endpoints    8 healthy
Decode endpoints     2 healthy
```

## Four default live charts

### 1. TTFT P95 over time

Shows Prefill-side user experience.

### 2. ITL P95 over time

Shows Decode interactivity.

### 3. Prefill vs Decode running requests

Two lines on the same role-aware chart.

### 4. Decode KV utilization

Shows whether Decode is approaching its capacity boundary.

Do not show 15 raw charts during execution.

---

# 43. Benchmark validity gates

Before presenting a PD result as valid, automatically check the following.

## Experiment parity

- same model,
- same runtime/image where intended,
- same total accelerator budget for resource-parity claims,
- same workload,
- same arrival pattern,
- same seed,
- same measurement duration,
- same client configuration.

## PD functionality

- P/D decisions observed,
- role-correct routing observed,
- KV handoff observed,
- transfer failure rate acceptable.

## Measurement completeness

- enough successful requests,
- no unexplained deployment restarts,
- required metrics present,
- warmup excluded consistently,
- same analysis windows.

## Load validity

For saturation claims:

- enough load stages to observe the capacity boundary,
- no client-side generator bottleneck,
- queue behavior collected.

## Resource parity label

Every headline comparison must show:

```text
RESOURCE PARITY: YES / NO
```

---

# 44. Results page information architecture

Recommended order:

```text
1. Executive Result
2. Why PD helped / hurt
3. TTFT vs Decode Interactivity
4. Prefill Interference Isolation
5. Throughput / Goodput / Saturation
6. P/D Pool Balance
7. KV Transfer
8. Workload Geometry
9. P:D Ratio & Parallelism Tuning
10. Resource Efficiency
11. Per-Pod / Diagnostics
12. Methodology & Raw Artifacts
```

The order is causal rather than simply listing all metrics.

---

# 45. Results — Executive Result

The first screen should answer whether P/D was beneficial for this workload.

Example layout:

```text
P/D Disaggregation                                  VALID
16× H200 · gpt-oss-120b · 5k/250 · resource parity

                         Aggregated   Symmetric PD   Tuned PD
SLO Goodput                ...            ...          ...
ITL P95                    ...            ...          ...
TTFT P95                   ...            ...          ...
Output tok/s               ...            ...          ...
Max Stable Rate            ...            ...          ...
Interference Penalty       ...            ...          ...

Tuned PD vs Aggregated
ITL P95              ↓ ...%
SLO Goodput          ↑ ...%
Output throughput    ↑ ...%
TTFT P95             ↑/↓ ...%
```

Do not hide a TTFT regression behind a large throughput win.

---

# 46. Primary KPI hierarchy

## Tier 1 — PD decision KPIs

These should be at the top of the report:

1. **SLO Goodput**
2. **ITL / TPOT P95 and P99**
3. **TTFT P95 and P99**
4. **Maximum Stable Request Rate**
5. **Output Tokens/s**
6. **Decode Interference Penalty**

## Tier 2 — causal operational evidence

- P/D decision ratio,
- Prefill running/queued requests,
- Decode running requests,
- Decode KV utilization,
- transfer health,
- router scheduler latency,
- per-role utilization.

## Tier 3 — secondary request metrics

- E2E mean/P50/P95/P99,
- requests/s,
- total tokens/s,
- failure rate,
- input/output token distributions.

---

# 47. Results — Latency decomposition

Never present "latency" as one number.

Show:

```text
TTFT  → Prefill / queue / transfer sensitive
ITL   → Decode interactivity
TPOT  → output-token generation rate
E2E   → overall request completion
```

Recommended table:

| Metric | P50 | P90 | P95 | P99 | Meaning |
|---|---:|---:|---:|---:|---|
| TTFT | | | | | Prompt-to-first-token |
| ITL | | | | | Token-to-token interactivity |
| TPOT | | | | | Generation efficiency |
| E2E | | | | | Whole request |

Compare all experiment arms in the same panel.

---

# 48. Results — TTFT vs ITL trade-off chart

This should be a signature PD chart.

Use a scatter / Pareto chart:

```text
X = TTFT P95
Y = ITL P95
point = experiment arm / P:D ratio
bubble = SLO goodput or output tokens/s
```

Interpretation:

- left is better TTFT,
- lower is better ITL,
- larger bubble is more useful capacity.

This makes it visually obvious that PD tuning is a multi-objective problem.

---

# 49. Results — Prefill interference evidence

Use a timeline with aligned events:

```text
Panel A: long-Prefill arrival rate
Panel B: Prefill running / queue
Panel C: Decode ITL P95
Panel D: Decode running requests / KV utilization
```

Highlight Prefill burst windows.

The key question:

```text
Did Decode ITL spike when Prefill load spiked?
```

Show the answer for Aggregated and P/D side by side.

Derived summary:

```text
Decode ITL P95 increase during Prefill bursts
Aggregated   +...%
PD           +...%
Isolation improvement = ...
```

---

# 50. Results — Throughput and saturation

Show load sweep charts.

## Chart A — Offered rate vs achieved request throughput

Detect saturation.

## Chart B — Offered rate vs output tokens/s

Shows useful generation capacity.

## Chart C — Offered rate vs TTFT P95

Shows Prefill saturation.

## Chart D — Offered rate vs ITL P95

Shows Decode interactivity collapse point.

## Chart E — Offered rate vs SLO Goodput

This should be the main capacity chart.

Mark the Maximum Stable Request Rate for each arm.

---

# 51. Results — P/D pool balance

The report should identify which pool is the bottleneck.

## Prefill signals

- `vllm:num_requests_running{pod=~".*prefill.*"}` or equivalent,
- Prefill queue/waiting requests when available,
- Prefill accelerator utilization,
- Prefill throughput calibration utilization.

## Decode signals

- `vllm:kv_cache_usage_perc{pod=~".*decode.*"}` or equivalent,
- Decode running requests,
- Decode accelerator utilization,
- ITL/TPOT.

## Balance diagnosis

Example:

```text
Prefill saturation: 92%
Decode KV usage:     54%
Conclusion: Prefill-bound
Recommendation: shift accelerator budget toward Prefill
```

or:

```text
Prefill saturation: 48%
Decode KV usage:     96%
Conclusion: Decode-bound
Recommendation: increase Decode capacity / parallelism
```

---

# 52. Derived P/D Balance Index

If normalized capacity estimates are available, Compute:

```text
Prefill Pressure = observed Prefill load / calibrated Prefill capacity
Decode Pressure  = normalized Decode capacity signal
```

Then report:

```text
Balance Gap = |Prefill Pressure - Decode Pressure|
```

Use this only as a derived diagnostic, not as a universal industry metric.

Always show the underlying signals beside it.

---

# 53. Results — KV transfer

KV transfer can negate PD benefits if it is slow or unreliable.

Show only metrics that the selected connector/runtime actually exposes.

## Required evidence

- connector backend,
- transport path,
- transfer success/failure count where available,
- timeout/error count,
- role peer connectivity,
- whether transfer evidence was complete.

## Valuable optional metrics

- transfer latency distribution,
- bytes transferred/request,
- effective transfer bandwidth,
- transfer wait contribution to TTFT,
- RDMA vs TCP comparison.

## Chart

If timing is available:

```text
KV Transfer Latency P50 / P95 / P99 by load stage
```

If only logs are available, show a functional summary instead of a fake latency chart.

---

# 54. Results — Router evidence

Current useful signals include:

```text
llm_d_epp_pd_decision_total
llm_d_epp_scheduler_e2e_duration_seconds
```

Show:

- percentage of requests using the intended P/D path,
- router scheduling latency,
- Prefill endpoint distribution,
- Decode endpoint distribution,
- fallback events where detectable.

The report should prove the benchmark was actually routed through P/D.

---

# 55. Results — Decode KV pressure

Decode holds request KV for generation and can become the dominant capacity constraint.

Show:

```text
Decode KV utilization over time
Decode KV utilization by load stage
ITL P95 vs Decode KV utilization
```

A useful chart:

```text
X = Decode KV utilization
Y = ITL P95
```

This can reveal the point at which Decode capacity begins to collapse.

---

# 56. Results — Workload geometry heatmap

Use an ISL × OSL heatmap.

Possible cell metric:

```text
PD SLO Goodput improvement vs Aggregated
```

or:

```text
ITL P95 improvement
```

Example:

```text
                OSL
             200   500   1000
ISL   200      ...   ...    ...
     2000      ...   ...    ...
     5000      ...   ...    ...
    10000      ...   ...    ...
```

This should answer:

> For which workload shapes is PD actually valuable?

That is much more useful than reporting one fixed benchmark point.

---

# 57. Results — P:D ratio tuning

For each tested topology record:

```text
P replicas
P TP
P accelerators
D replicas
D TP
D accelerators
P:D accelerator ratio
P:D replica ratio
TTFT
ITL
SLO goodput
output tokens/s
transfer health
```

Recommended charts:

1. P accelerator share vs TTFT P95
2. P accelerator share vs ITL P95
3. P accelerator share vs SLO goodput
4. TTFT vs ITL Pareto frontier

Highlight the recommended topology.

---

# 58. Results — Resource efficiency

Raw throughput without resource normalization can be misleading.

Show:

```text
Output tokens / accelerator-second
Successful requests / accelerator-second
SLO-good requests / accelerator-second
GPU-hours per 1M output tokens     if duration and device count permit
```

Optional when power metrics are available:

```text
output tokens / joule
SLO-good requests / kWh
```

Do not invent cost numbers unless the product has an explicit price source.

---

# 59. Results — Per-role accelerator metrics

Keep separate.

## Prefill

- accelerator utilization,
- memory utilization,
- running requests,
- queue if exposed.

## Decode

- accelerator utilization,
- memory/KV usage,
- running requests,
- ITL.

Avoid a single cluster-wide utilization average that hides an imbalanced P/D split.

---

# 60. Results — Per-Pod diagnostics

Default page should stay readable, but diagnostics should allow expansion.

## Prefill table

| Pod | TP | Running | Queue | Accelerator util | Errors |
|---|---:|---:|---:|---:|---:|

## Decode table

| Pod | TP | Active req | KV usage | ITL contribution | Errors |
|---|---:|---:|---:|---:|---:|

## Transfer table

| P Pod | D Pod | Backend | Transfers | Failures | P95 latency if available |
|---|---|---|---:|---:|---:|

---

# 61. Results — Bottleneck diagnosis engine

Automatically generate a bounded diagnosis based on observed evidence.

## Prefill-bound

Conditions may include:

- Prefill running/queue high,
- TTFT rising,
- Decode KV moderate,
- ITL healthy.

Recommendation:

```text
Increase Prefill capacity or reduce P TP overhead depending on the model/hardware profile.
```

## Decode-bound

- Decode KV high,
- Decode active requests high,
- ITL rising,
- Prefill has headroom.

Recommendation:

```text
Increase Decode accelerator share / replicas / parallelism.
```

## Transfer-bound

- Prefill and Decode compute have headroom,
- TTFT rises,
- transfer timing/errors worsen,
- network evidence degraded.

Recommendation:

```text
Inspect transport/RDMA path and transfer topology before adding compute.
```

## Router-bound

- P/D pools healthy,
- scheduler latency rises,
- routing errors/fallbacks observed.

Recommendation:

```text
Inspect EPP scheduling path rather than model-server capacity.
```

Do not produce a diagnosis when required evidence is missing.

---

# 62. Current guide benchmark result — how the UI should interpret it

The current guide publishes a long-input-heavy example at approximately:

```text
ISL:OSL = 5000:250 = 20:1
rate = 45 req/s
16 H200 GPUs
```

The published comparison demonstrates a very important PD trade-off:

```text
E2E mean / tail improve strongly
ITL improves strongly
TTFT can increase
```

This should directly influence the product design:

> A PD result must never be summarized as "latency improved" without stating **which latency**.

The first screen should always split:

```text
TTFT
vs
ITL / TPOT
vs
E2E
```

---

# 63. Report generation — required sections

The report should be generated from normalized experiment metadata and collected evidence.

Recommended sections:

```text
1. Executive Summary
2. Test Environment
3. Experiment Arms
4. P/D Architecture
5. Workload & Methodology
6. Deployment & Functional Validation
7. Phase-Split / KV-Transfer Evidence
8. Latency Trade-off
9. Prefill Interference Isolation
10. Throughput / Goodput / Saturation
11. Pool Balance & Bottlenecks
12. Workload Geometry
13. P:D Topology Tuning
14. Resource Efficiency
15. Trade-offs / Limitations
16. Reproducibility Artifacts
```

---

# 64. Report Section 1 — Executive Summary

Headline example:

```text
Under a 5k-input / 250-output long-context workload and a fixed 16-GPU budget,
the tuned P/D topology substantially reduced Decode inter-token tail latency and
increased SLO-constrained serving capacity, while TTFT increased because a smaller
share of total compute was assigned to Prefill. KV handoff remained healthy and the
Decode pool stayed isolated from Prefill bursts until the measured saturation point.
```

Only claim mechanisms supported by collected evidence.

Include:

- winner by SLO goodput,
- ITL delta,
- TTFT delta,
- max stable rate delta,
- output throughput delta,
- resource parity status,
- major trade-off.

---

# 65. Report Section 2 — Test Environment

## Cluster snapshot

- cluster name/id,
- Kubernetes version,
- provider,
- node types used,
- accelerator model/count,
- interconnect/network capability,
- RDMA/RoCE/IB/EFA status if relevant,
- placement topology,
- host CPU/memory where relevant.

## Software

- llm-d version/commit,
- llm-d-router version,
- llm-d-benchmark version,
- inference-perf version,
- vLLM/SGLang version,
- image digest/tag,
- connector backend/version where available,
- driver/runtime versions.

---

# 66. Report Section 3 — Experiment Arms

Use a diff table.

| Parameter | Aggregated | Symmetric PD | Tuned PD |
|---|---|---|---|
| Model | same | same | same |
| Runtime | same | same | same |
| GPU budget | 16 | 16 | 16 |
| P replicas | N/A | ... | 8 |
| P TP | N/A | ... | 1 |
| D replicas | N/A | ... | 2 |
| D TP | N/A | ... | 4 |
| Transfer | none | NIXL | NIXL |
| Transport | none | ... | RDMA/UCX |
| Router PD | off | on | on |

Include a prominent parity badge.

---

# 67. Report Section 4 — P/D Architecture

Diagram:

```text
Client
  ↓
Gateway / EPP
  ↓
P/D Decider
  ↓
Prefill pool
  ↓ KV
Transfer backend
  ↓
Decode pool
  ↓
Response
```

Record:

- P/D role labels,
- routing profile,
- connector,
- transport,
- P/D accelerator split,
- P/D TP configuration.

---

# 68. Report Section 5 — Benchmark methodology

Record:

## Workload

- input distribution,
- output distribution,
- ISL:OSL ratio,
- data type,
- streaming mode.

## Load

- arrival type,
- rate stages,
- workers,
- concurrency,
- stage duration,
- warmup,
- repeats,
- seed.

## SLO

- success threshold,
- TTFT threshold,
- ITL/TPOT threshold,
- queue stability rule,
- transfer error tolerance.

## Parity

State exactly which parameters were locked across arms.

---

# 69. Report Section 6 — Deployment & Validation

Use a short matrix.

| Check | Aggregated | Symmetric PD | Tuned PD |
|---|---|---|---|
| Pods ready | ✓ | ✓ | ✓ |
| Endpoint smoke | ✓ | ✓ | ✓ |
| Prefill role | N/A | ✓ | ✓ |
| Decode role | N/A | ✓ | ✓ |
| P/D decision | N/A | ✓ | ✓ |
| KV handoff | N/A | ✓ | ✓ |
| Metrics complete | ✓ | ✓ | ✓ |

Include timestamps and warnings.

---

# 70. Report Section 7 — P/D functional evidence

This section should appear before performance charts.

Show:

- P/D decision count/ratio,
- selected P endpoint counts,
- selected D endpoint counts,
- transfer backend/path,
- transfer success/failure evidence,
- any fallback behavior.

This establishes that the intended architecture actually ran.

---

# 71. Report Section 8 — Latency trade-off

Required charts:

1. TTFT percentile comparison
2. ITL percentile comparison
3. E2E percentile comparison
4. TTFT vs ITL Pareto chart

Summary must explicitly state:

```text
TTFT: improved / regressed / neutral
ITL:  improved / regressed / neutral
E2E:  improved / regressed / neutral
```

---

# 72. Report Section 9 — Prefill interference isolation

Required for `Full Evaluation` and `Interactivity` goals.

Include:

- burst timing,
- Prefill load,
- Decode ITL time series,
- Decode interference penalty,
- comparison across arms.

This is the strongest direct evidence of P/D quality-of-service value.

---

# 73. Report Section 10 — Capacity / goodput

Include:

- offered request rate,
- achieved request rate,
- output tokens/s,
- total tokens/s,
- SLO goodput,
- success rate,
- maximum stable request rate.

Mark the saturation point for each arm.

---

# 74. Report Section 11 — Pool balance

For each load stage show:

```text
Prefill pressure
Decode pressure
TTFT
ITL
Decode KV usage
```

Then classify:

```text
Prefill-bound / Decode-bound / Transfer-bound / Balanced / Inconclusive
```

Include evidence behind the classification.

---

# 75. Report Section 12 — Workload geometry

Show the ISL × OSL heatmap and identify:

- where P/D wins,
- where it is neutral,
- where overhead outweighs benefit.

This prevents a guide-specific long-input benchmark from being overgeneralized to every inference workload.

---

# 76. Report Section 13 — P:D tuning

Show:

- tested topology table,
- accelerator split,
- TTFT,
- ITL,
- goodput,
- Pareto frontier,
- recommended operating point.

Explain *why* the recommended point was selected according to the task's SLO profile.

---

# 77. Report Section 14 — Resource efficiency

Include:

- accelerators per arm,
- accelerator-seconds,
- output tokens / accelerator-second,
- SLO good requests / accelerator-second,
- optional energy metrics if available.

Do not report dollar cost without a real price source.

---

# 78. Report Section 15 — Trade-offs & limitations

Automatically include relevant warnings, for example:

- TTFT increased because Prefill was intentionally allocated less compute,
- high-bandwidth transfer path unavailable,
- connector timing metrics unavailable,
- comparison was not resource parity,
- runtime restarted during one stage,
- selected workload is outside the recommended PD regime,
- calibration reused a guide reference rather than current hardware measurement.

A strong report shows limitations rather than hiding them.

---

# 79. Report Section 16 — Reproducibility artifacts

Attach or link:

- semantic task config,
- resolved deployment config,
- generated router values,
- generated P/D manifests,
- benchmark profile,
- run metadata,
- raw inference-perf result,
- processed metrics summary,
- Prometheus snapshots,
- relevant router/model-server logs,
- calibration result,
- config hashes / image digests.

---

# 80. Suggested normalized task schema

```yaml
pdEvaluationTask:
  id: pd-eval-001
  clusterId: cluster-001

  serving:
    model: openai/gpt-oss-120b
    runtime: vllm
    image: <resolved>
    precision: auto
    blockSize: 128

  candidate:
    prefill:
      replicas: 8
      tensorParallel: 1
    decode:
      replicas: 2
      tensorParallel: 4

  transfer:
    backend: nixl
    transport: auto
    networkProfile: <derived>

  router:
    mode: standalone
    pdPolicy: always-disaggregate
    prefillScheduling: token-load
    decodeScheduling: active-request
    peakPrefillThroughput:
      source: calibrated
      value: <measured>

  comparison:
    resourceParity: true
    arms:
      - aggregated
      - symmetric-pd
      - tuned-pd

  benchmark:
    preset: full-pd-evaluation
    workloads:
      - guide-low-rate
      - prefill-interference
      - saturation-sweep
      - geometry-sweep
      - pd-ratio-sweep
    slo:
      minSuccessRate: <value>
      maxTTFTP95: <value>
      maxITLP95: <value>

  observability:
    router: true
    prefill: true
    decode: true
    transfer: true
    resources: true
```

---

# 81. Suggested normalized run result schema

```yaml
pdRunResult:
  validity:
    valid: true
    resourceParity: true
    pdDecisionVerified: true
    kvTransferVerified: true
    metricsComplete: true

  workload:
    inputTokens:
      mean: 5000
    outputTokens:
      mean: 250
    offeredRate: 45

  latency:
    ttft:
      p50: ...
      p95: ...
      p99: ...
    itl:
      p50: ...
      p95: ...
      p99: ...
    tpot:
      p95: ...
    e2e:
      p95: ...

  throughput:
    requestsPerSec: ...
    outputTokensPerSec: ...
    totalTokensPerSec: ...
    sloGoodput: ...
    maxStableRate: ...

  pd:
    decisionRatio: ...
    interferencePenalty: ...
    prefillPressure: ...
    decodePressure: ...
    bottleneck: decode

  transfer:
    backend: nixl
    transport: rdma
    verified: true
    failures: 0
    latencyP95: null  # null when runtime did not expose it

  efficiency:
    acceleratorSeconds: ...
    outputTokensPerAcceleratorSecond: ...
    sloGoodRequestsPerAcceleratorSecond: ...
```

---

# 82. Backend mapping model

The product should map semantic config to guide/runtime assets.

```text
cluster accelerator
+ runtime
+ infrastructure provider
+ P/D topology
+ transfer backend
+ routing mode
       ↓
resolved deployment path
+ P patch
+ D patch
+ router values
+ network components
+ monitoring components
```

Examples:

```text
NVIDIA + vLLM + NIXL + base
→ guides/pd-disaggregation/modelserver/gpu/vllm/base

Intel XPU + vLLM
→ guides/pd-disaggregation/modelserver/xpu/vllm

Intel XPU + vLLM + RDMA
→ guides/pd-disaggregation/modelserver/xpu/vllm-rdma
```

The user selects semantics; the backend resolves paths.

---

# 83. Intel XPU considerations

Because the guide includes Intel XPU and an XPU RDMA path, the product should not hard-code NVIDIA-specific UI concepts.

Use generic concepts:

```text
Accelerator
P accelerator count
D accelerator count
Network capability
KV transfer backend
Transport
```

Only show vendor-specific resource names and runtime flags under resolved metadata / Advanced.

For XPU evaluation, the same causal proof still applies:

```text
P/D split verified
      ↓
KV transfer verified
      ↓
Decode isolated from Prefill
      ↓
ITL / SLO goodput improves
```

Do not judge XPU P/D success by whether its exact replica/TP values match the NVIDIA guide preset.

---

# 84. DisaggregatedSet variant

The guide also includes a DisaggregatedSet-managed variant.

Treat it as a deployment-orchestration option, not a different benchmark definition.

UI concept:

```text
Deployment Management
● Standard Prefill + Decode resources
○ DisaggregatedSet
```

When selected, backend records:

- slices,
- coordinated rollout semantics,
- placement domains/policy,
- resolved resource topology.

The Results and Report remain focused on the same PD evidence.

---

# 85. What data must be visible in Benchmark Results

Minimum required list:

## Request performance

- success/failure,
- requests/s,
- output tokens/s,
- total tokens/s,
- TTFT P50/P95/P99,
- ITL P50/P95/P99,
- TPOT P50/P95/P99,
- E2E P50/P95/P99.

## PD routing evidence

- P/D decisions,
- P/D decision ratio,
- router scheduler latency,
- P endpoint distribution,
- D endpoint distribution.

## Prefill pool

- running requests,
- queue/waiting when available,
- per-role accelerator utilization,
- calibration-relative pressure.

## Decode pool

- active/running requests,
- Decode KV utilization,
- per-role accelerator utilization,
- ITL/TPOT.

## Transfer

- connector + transport,
- handoff verified,
- errors/timeouts,
- latency/bytes/bandwidth if actually exposed.

## Derived

- SLO goodput,
- max stable rate,
- Decode interference penalty,
- P/D bottleneck classification,
- accelerator efficiency,
- resource parity state.

---

# 86. Data that should NOT dominate the first screen

Keep these in Diagnostics / Environment unless they directly explain a failure:

- Kubernetes object counts,
- pod UIDs,
- raw node labels,
- every environment variable,
- full connector JSON,
- full EPP plugin YAML,
- raw Prometheus series,
- all percentiles for every metric,
- raw logs.

The first screen should answer **whether PD helped and why**.

---

# 87. Recommended signature charts

If the product can only implement six PD-specific charts initially, prioritize these:

## 1. TTFT vs ITL Pareto

Shows the defining latency trade-off.

## 2. Prefill Burst vs Decode ITL Timeline

Proves interference isolation.

## 3. SLO Goodput vs Offered Load

Shows real serving capacity.

## 4. Prefill Pressure vs Decode Pressure

Shows pool imbalance and bottleneck.

## 5. P:D Accelerator Share vs SLO Goodput

Shows why independent tuning matters.

## 6. ISL × OSL PD Benefit Heatmap

Shows when the architecture is useful.

Transfer latency becomes a seventh signature chart when the connector exposes reliable timing.

---

# 88. Recommended result-page first screen

```text
P/D Disaggregation                                  VALID
openai/gpt-oss-120b · 16× H200 · 5k/250 · 45 QPS

                         Aggregated        Tuned PD
SLO Goodput               27 req/s          41 req/s
ITL P95                    180 ms             8 ms
TTFT P95                   1.5 s             1.7 s
Output tok/s               8.2k              12.0k
Max Stable Rate            31                 45

PD Value
Decode interactivity       +++++++++
Serving capacity           +++++++
TTFT                       slight regression
Resource parity            ✓
KV transfer                ✓ healthy

WHY?
Prefill separated from Decode
        ↓
Decode ITL stays stable during Prefill bursts
        ↓
Decode pool can be sized independently
        ↓
More requests meet TTFT + ITL SLO simultaneously
        ↓
SLO Goodput increases
```

Numbers above are UI illustration only unless populated from the actual run.

---

# 89. How to demonstrate the maximum value of P/D

The strongest PD report is not:

```text
Throughput +X%
```

It is:

```text
1. Same accelerator budget
2. Same model/runtime/workload
3. Aggregated workers show Decode ITL degradation during long Prefill bursts
4. PD proves role split and KV handoff
5. PD Decode ITL remains stable under the same bursts
6. Independent P:D tuning finds a better SLO Pareto point
7. SLO Goodput increases at the same resource budget
8. Workload sweep shows exactly where the benefit appears and disappears
```

This demonstrates **architecture value**, not just a lucky benchmark number.

The maximum-value causal chain is:

```text
Long / bursty Prefill traffic
        ↓
Aggregated serving couples Prefill and Decode
        ↓
Decode token scheduling is disturbed
        ↓
ITL / TPOT tail worsens
        ↓
Interactive SLO capacity is limited

                 versus

P/D splits the phases
        ↓
KV moves to dedicated Decode pool
        ↓
Decode no longer competes directly with new Prefills
        ↓
ITL tail becomes stable
        ↓
P and D capacity can be tuned separately
        ↓
More requests satisfy BOTH TTFT and ITL SLOs
        ↓
SLO Goodput / accelerator increases
```

---

# 90. PD benchmark decision matrix

Use this to automatically contextualize results.

| Observation | Interpretation |
|---|---|
| ITL improves, TTFT regresses, SLO goodput improves | Expected useful PD trade-off |
| ITL improves, TTFT regresses, goodput worsens | Too little Prefill capacity / transfer overhead |
| TTFT improves, ITL worsens | Decode under-provisioned |
| Both worsen, transfer slow | Transfer/network likely dominates |
| Both pools underutilized, scheduler latency high | Router/control-plane issue |
| Decode KV near full, Prefill idle | Shift resources toward Decode |
| Prefill queue high, Decode KV low | Shift resources toward Prefill |
| Short/short workload shows no gain | PD may be unnecessary for that workload |

---

# 91. Configuration-to-report traceability

Every headline metric should be traceable back to configuration.

Example:

```text
Report: ITL P95 = 8 ms
        ↓
Run: tuned-pd / rate-45 / repeat-2
        ↓
Topology: 8P TP1 / 2D TP4
        ↓
Transfer: NIXL / RDMA
        ↓
Router: always-disagg + role-aware profiles
        ↓
Image / commit / config hash
```

This allows a user to reproduce the exact result rather than only export a screenshot.

---

# 92. Recommended backend entities

```text
PDTask
  ├─ ClusterSnapshot
  ├─ CandidatePDConfig
  ├─ DerivedExperimentArms[]
  ├─ CalibrationArtifact
  ├─ Deployment
  │    ├─ RouterDeployment
  │    ├─ PrefillDeployment
  │    ├─ DecodeDeployment
  │    └─ TransferPath
  ├─ ValidationEvidence
  ├─ BenchmarkPlan
  ├─ BenchmarkRuns[]
  ├─ NormalizedMetrics
  ├─ PDAnalysis
  └─ Report
```

This model is better than storing one giant YAML blob because it supports cloning, retuning P:D ratio, rerunning only benchmarks, and generating controlled comparisons.

---

# 93. Recommended actions by task state

## Draft

- Edit
- Delete
- Create & Deploy

## Deploying

- View progress
- View logs
- Cancel deployment if supported

## Ready

- Run Full Evaluation
- Run selected phase
- Edit Benchmark Plan
- Clone topology

## Completed

- View Results
- Generate Report
- Compare runs
- Retune P:D Ratio
- Rerun
- Export artifacts

## Failed

- View diagnosis
- Retry failed stage
- Edit configuration when configuration-related

---

# 94. Do not ask the user for backend-derived values repeatedly

Once Deployment exists, Benchmark should not ask again for:

```text
namespace
endpoint URL
gateway class
model
runtime
P/D pod names
service names
router service
connector peer addresses
```

Resolve them from the deployment entity.

Only benchmark workload/SLO decisions should remain editable.

---

# 95. Guide reproduction vs production evaluation

Keep them distinct.

## Guide Reproduction

Goal:

> Did I reproduce the repository's known P/D path?

Use guide-shaped topology/workloads where compatible.

## Production Evaluation

Goal:

> Is P/D the best architecture for my workload and cluster?

Requires:

- resource-parity baseline,
- workload geometry,
- SLO definition,
- P:D tuning,
- transfer/network evidence.

A successful guide reproduction does not automatically mean the topology is production-optimal.

---

# 96. Recommended report verdicts

Avoid a simplistic Pass/Fail only.

Use one of:

```text
STRONG PD BENEFIT
PD BENEFIT WITH TTFT TRADE-OFF
WORKLOAD-SPECIFIC BENEFIT
NO MATERIAL BENEFIT
TRANSFER-LIMITED
PREFILL-UNDERPROVISIONED
DECODE-UNDERPROVISIONED
INCONCLUSIVE — EVIDENCE INCOMPLETE
```

Each verdict must link to the metrics that caused it.

---

# 97. Final product principle

The P/D Evaluate experience should make this visible to the user:

> **P/D Disaggregation is not a deployment checkbox. It is a resource-allocation and QoS architecture.**

The product should therefore guide the user through:

```text
Is my workload suitable?
        ↓
How should I split P and D resources?
        ↓
Can KV move fast enough?
        ↓
Is disaggregation really happening?
        ↓
Did it isolate Decode from Prefill?
        ↓
Which pool is now the bottleneck?
        ↓
What P:D ratio gives the best TTFT / ITL / goodput trade-off?
        ↓
Does the same accelerator budget serve more SLO-good traffic?
```

That is the story that best exposes the maximum value of `pd-disaggregation`.

---

# 98. Current guide facts used by this design

This README intentionally tracks the current `llm-d/guides/pd-disaggregation` structure as reviewed on 2026-09-06, including:

- reference `openai/gpt-oss-120b` deployment,
- 8 Prefill TP1 + 2 Decode TP4 reference topology,
- NIXL/UCX default vLLM KV transfer,
- role-aware llm-d Router P/D scheduling,
- guide Prefill throughput calibration field,
- standalone or Gateway routing,
- monitoring of separate Prefill and Decode pools,
- guide saturation workload around 5k ISL / 250 OSL at 45 req/s,
- low-rate latency profile,
- aggregated resource comparison,
- supported GPU/TPU/AMD/XPU variants,
- optional XPU RDMA and alternative transfer paths.

The implementation resolver should use the repository commit/tag saved on the task rather than assuming these defaults never change.

