# Evaluate UI Design — Tiered Prefix Cache

> Scope: redesign the existing **Evaluate** workflow for the llm-d `tiered-prefix-cache` guide, from task creation through deployment, validation, benchmark execution, results analysis, and final report generation.
>
> Assumption: **Cluster is configured on a separate Cluster page.** Evaluate only reads the selected cluster's runtime/resource metadata. It does not ask the user to configure the cluster again.

---

## 1. Product goal

The Evaluate experience should answer five questions in order:

1. **What do I want to evaluate?** — model, serving runtime, cache topology, connector, routing topology.
2. **Is this configuration valid on the current cluster?** — hardware, memory, storage, gateway, compatibility.
3. **Did the deployment really work?** — not only `Pod Running`, but endpoint, inference, cache offload, metrics.
4. **Does Tiered Prefix Cache provide measurable value?** — compare a controlled HBM-only baseline against the tiered candidate under real cache pressure.
5. **Can I export a complete, reproducible report?** — environment, methodology, results, cache evidence, resource evidence, trade-off analysis, artifacts.

The UI should tell one causal story:

```text
Working Set > HBM
      ↓
HBM eviction occurs
      ↓
CPU / filesystem tier retains evicted KV
      ↓
Effective cache capacity and reusable prefix lifetime increase
      ↓
Cache misses / prefill recomputation decrease
      ↓
TTFT tail and queue pressure improve
      ↓
Throughput / maximum stable request rate improve
```

A Tiered Prefix Cache benchmark is incomplete if it only shows TTFT and throughput without proving the middle of this chain.

---

# 2. Key UX changes from the current design

## 2.1 Keep the existing Evaluate landing page

The current top-level structure is useful:

```text
Evaluate
 ├─ Benchmark Task A
 ├─ Benchmark Task B
 ├─ Benchmark Task C
 └─ [New Task]
```

Do **not** turn the landing page into a configuration page. It should remain a task list / history / status page.

### Recommended task card/list fields

| Field | Example | Purpose |
|---|---|---|
| Task name | `B60 Qwen3-32B Native CPU Offload` | Human identifier |
| Status | `Ready / Benchmarking / Completed / Failed` | Current lifecycle |
| Model | `Qwen/Qwen3-32B` | Fast context |
| Runtime | `vLLM` | Fast context |
| Accelerator | `4× Intel B60` | Read from cluster/deployment |
| Experiment | `HBM-only vs HBM + 100 GiB CPU` | Most important comparison |
| Routing | `Standalone / EPP` | Topology context |
| Workload | `Tiered Cache Full Evaluation` | Benchmark type |
| Latest headline result | `TTFT P99 -42% · Stable Rate +31%` | Only after completion |
| Created / Updated | timestamp | History |

### Card actions

- **Open** — task detail.
- **Clone** — create another task from this configuration.
- **Rerun benchmark** — reuse deployment/config if still valid.
- **Generate / View Report** — available when results are valid.
- **Delete** — lifecycle cleanup.

Do not expose Kubernetes low-level fields on the landing page.

---

# 3. Replace the large “New Task” modal with a full-page wizard

The current problem is that Configuration and Benchmark parameters are all presented at once. For this guide, that causes high cognitive load because many fields are dependent: hardware constrains model/TP; runtime constrains connector; connector constrains cache tiers; routing determines benchmark gateway class; filesystem requires storage support.

## Recommended interaction

`New Task` should navigate to a dedicated route, for example:

```text
/evaluate/new
```

Use a **4-step wizard** rather than a large modal:

```text
1. Recommendation & Goal
        ↓
2. Candidate Configuration
        ↓
3. Benchmark Plan
        ↓
4. Review & Create
```

A sticky right-hand **Experiment Summary** stays visible through all four steps.

### Why 4 steps

- Fewer than 4 steps still puts too many dependent fields together.
- More than 4 creates unnecessary navigation overhead.
- Deployment and benchmark execution happen **after** task creation on the task detail page; they should not be mixed into the creation wizard.

---

# 4. Where the “recommended configuration” should live

Recommendation should **not** be a late warning after the user has configured everything.

Use recommendations in three layers:

## Layer A — recommendation before selection (primary)

Place a **Recommended for this cluster** card at the top of Step 1.

Example:

```text
Recommended for current cluster

Intel B60 × 4
Qwen/Qwen3-32B
vLLM Native OffloadingConnector
TP = 4
HBM + 100 GiB CPU tier
Standalone EPP

[Use Recommended Configuration]
[Why this configuration?]
```

This is the most important recommendation surface.

## Layer B — contextual recommendations while editing

When a user changes Model / Runtime / Connector / Tier, update a small inline recommendation or warning:

```text
✓ Recommended on this cluster
```

or

```text
⚠ Qwen3-32B + LMCache is not the guide-tested B60 path.
Guide-tested LMCache B60 profile uses Qwen3-8B, TP=1.
```

Compatible values should be filtered or disabled before the user can form an invalid configuration.

## Layer C — final review recommendation

Step 4 should show:

```text
Configuration quality
✓ Guide-compatible
✓ Resources sufficient
✓ Benchmark comparison is controlled
△ CPU cache size differs from guide default
```

This is validation, not the primary recommendation surface.

---

# 5. Recommendation engine

Recommendations should be deterministic and explainable, not an opaque AI guess.

## Inputs read from the existing Cluster object

Evaluate reads only:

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
cluster.storageClasses[]
cluster.rwxStorageAvailable
cluster.gatewayProviders[]
cluster.monitoringAvailable
cluster.labels / topology
```

No cluster configuration controls are shown in Evaluate.

## Recommendation logic

```text
Cluster snapshot
 + guide compatibility matrix
 + installed runtime capabilities
 + user goal
         ↓
Recommended Preset
 + supported alternatives
 + disabled invalid combinations
 + reason strings
```

### Example guide-aware rules

| Cluster/path | Recommended guide profile |
|---|---|
| H100 GPU / vLLM native | Qwen3-32B, TP=2, CPU offload default 100 GB |
| Intel B60 / vLLM native | Qwen3-32B, TP=4, 4 XPUs/replica, CPU offload default 100 GB |
| Intel B60 / LMCache | Qwen3-8B, TP=1, 1 XPU/replica |
| TPU v7 | Qwen3-32B, TP=8, CPU tier |

CPU cache size recommendation must also respect actual host-memory headroom. Do not blindly recommend the guide default if the selected node cannot safely provide it.

### Recommendation output schema

```yaml
recommendation:
  presetId: xpu-vllm-native-cpu
  confidence: guide-tested
  serving:
    model: Qwen/Qwen3-32B
    runtime: vllm
    replicas: 1
    tensorParallel: 4
  cache:
    mode: hbm_cpu
    backend: native
    cpuSizeGiB: 100
  routing:
    mode: standalone
  reasons:
    - Matches the guide-tested Intel B60 native-offload path
    - Four XPUs are available for TP=4
    - Host memory is sufficient for the requested CPU cache
  alternatives: []
```

---

# 6. New Task — Step 1: Recommendation & Goal

## Location

Full-page wizard, Step 1.

## Read-only environment summary

Show a compact card, not editable controls:

```text
Current Cluster
Intel B60 × 4     Host RAM 512 GiB
Kubernetes Ready  RWX Storage ✓
Gateway: none     Prometheus ✓

[View Cluster]
```

`View Cluster` navigates back to the Cluster page; it does not edit cluster state here.

## User inputs

| Field | Control | Required | Notes |
|---|---|---:|---|
| Task name | Text | Yes | Auto-suggest name from config |
| Evaluation template | Cards | Yes | `Tiered Prefix Cache` selected for this guide |
| Goal | Cards | Yes | `Full Evaluation` / `Guide Reproduction` / `Capacity` / `Custom` |

### Recommended goal presets

**Full Evaluation — recommended**

Runs:

1. deployment validation,
2. quick benchmark smoke test,
3. guide/shared-prefix reproduction run,
4. capacity/load sweep,
5. report generation.

This should be the default because it is the only preset that can support a complete report including maximum stable request rate and cache-pressure evidence.

**Guide Reproduction**

Runs the guide-shaped workload only. Good for reproducing known scenarios but does not by itself prove maximum stable rate.

**Capacity**

Focuses on load stages and saturation boundary.

**Custom**

Unlocks all workload parameters.

## Backend logic

- Read cluster snapshot.
- Resolve supported paths.
- Produce recommended preset.
- Disable incompatible choices before Step 2.
- Do not create Kubernetes resources yet.

## UI output

- Environment summary chips.
- Recommended configuration card.
- Compatibility badge.
- No charts.

---

# 7. New Task — Step 2: Candidate Configuration

The user configures the **candidate only**.

For Tiered Prefix Cache, the system automatically derives an HBM-only baseline whenever comparison mode is enabled.

This is a major UX simplification.

## 7.1 Serving section

### User-facing fields

| Field | UI | Default source | Backend mapping |
|---|---|---|---|
| Model | searchable select | recommendation | model manifest + benchmark model |
| Runtime | segmented control | recommendation | `MODEL_SERVER` / deployment path |
| Replicas | integer | preset | Deployment replica count |
| Tensor Parallel | integer, Advanced | recommendation | server TP argument / devices per replica |
| Image | default/custom, Advanced | guide | container image |
| Extra runtime args | code editor, Advanced | empty | model-server args |

### Do not expose

- Kustomize overlay path
- node selector generated from the cluster
- device resource name
- accelerator PCI addresses unless a separate advanced hardware-placement feature explicitly needs them

### Backend validation

Validate:

```text
accelerator count >= replicas × TP
model/runtime/path supported
image compatible
runtime args do not conflict with resolved connector settings
```

## UI presentation

One collapsed-friendly card:

```text
Serving
Qwen/Qwen3-32B
vLLM · 1 replica · TP4
[Edit] [Advanced]
```

Do not show every field when defaults are unchanged.

---

# 8. Step 2: Cache section

Ask for the semantic architecture first.

## User-facing Cache Architecture

```text
○ HBM only
● HBM + CPU RAM
○ HBM + CPU RAM + Filesystem
```

For a Tiered Prefix Cache candidate, default to `HBM + CPU RAM`.

## User-facing backend

```text
● vLLM Native OffloadingConnector   Recommended
○ LMCache
○ MooncakeStore
```

For SGLang, show HiCache-compatible options only.

## User-facing parameters

| Parameter | HBM only | HBM + CPU | HBM + CPU + FS |
|---|---:|---:|---:|
| Cache mode | Yes | Yes | Yes |
| Backend | N/A | Yes | Yes |
| CPU cache size | N/A | Yes | Yes |
| Filesystem storage | N/A | N/A | Yes |
| StorageClass | N/A | N/A | Yes |
| PVC capacity | N/A | N/A | Yes |

## Advanced only

- connector-specific environment variables,
- block configuration,
- LRU capacity,
- filesystem mount details,
- connector-specific tuning knobs.

## Backend mapping examples

### vLLM native CPU

```text
UI:
  runtime = vllm
  backend = native
  tiers = [hbm, cpu]

Backend:
  MODEL_SERVER=vllm
  CONNECTOR=native
  VARIANT=cpu
  INFRA_PROVIDER=<derived from cluster>
```

### vLLM native filesystem

```text
UI:
  runtime = vllm
  backend = native
  tiers = [hbm, cpu, filesystem]

Backend:
  CONNECTOR=native
  VARIANT=fs
  create/resolve RWX PVC
  mount /mnt/files-storage
```

### Intel XPU Native CPU

Resolve to the guide path equivalent of:

```text
modelserver/xpu/vllm/native/cpu/base/
```

### Intel XPU LMCache

Guide-tested default is a different serving profile: Qwen3-8B, one B60, TP=1. The recommendation/compatibility layer must make this visible before deployment.

## Cache architecture visualization

Use a compact topology diagram instead of explanatory paragraphs:

```text
HBM 6.85 GiB  ─────▶  CPU 20 GiB
     hot KV            offloaded KV

Effective configured cache: 26.85 GiB
```

For filesystem:

```text
HBM  →  CPU RAM  →  Shared FS
```

Use small capacity labels below each tier.

---

# 9. Step 2: Routing section

## User-facing input

```text
Routing Mode
● Standalone
○ Gateway
```

Standalone is the guide default and should be recommended when the goal is guide reproduction / lowest operational complexity.

If Gateway is selected, show only:

```text
Gateway Provider
Istio / AgentGateway / GKE
```

If the cluster already exposes exactly one supported gateway provider, preselect it.

## Backend-derived fields

Never ask the user to configure:

```text
PROVIDER_NAME
GATEWAY_CLASS
ENDPOINT_URL
ROUTER_STANDALONE_CHART
ROUTER_GATEWAY_CHART
```

Mapping:

| User topology | Router deploy | Runtime endpoint | Benchmark `gatewayClass` |
|---|---|---|---|
| Standalone | standalone chart | EPP Service ClusterIP | `epponly` |
| Istio | gateway chart | Gateway address | `istio` |
| AgentGateway | gateway chart | Gateway address | `agentgateway` |
| GKE Gateway | gateway chart | Gateway address | `gke` |

---

# 10. Step 2: Observability

Tiered Prefix Cache cannot be convincingly evaluated without cache/resource evidence.

Therefore observability should be **enabled by the task template**, not presented as a primary choice.

Show:

```text
Evidence Collection
✓ Benchmark metrics
✓ Prometheus runtime metrics
✓ Cache evidence
✓ Resource evidence
```

Advanced settings may allow disabling optional sources, but the UI must warn that the report will be incomplete.

Backend should deploy / enable the guide monitoring resources when required and available.

---

# 11. Automatic baseline derivation

Do not make the user configure Baseline and Candidate separately.

## Candidate

User-selected tiered configuration.

## Baseline

Backend clones the candidate and changes only the cache experiment variable:

```text
Candidate:
  Qwen3-32B
  vLLM
  TP4
  Replicas1
  Native Offload
  HBM + CPU 100 GiB

Baseline:
  Qwen3-32B
  vLLM
  TP4
  Replicas1
  HBM only
```

Lock for both arms:

- model,
- image/runtime version,
- replica count,
- TP,
- routing policy where possible,
- benchmark workload,
- seed,
- request-rate stages,
- prompt lengths,
- output lengths,
- benchmark duration,
- warmup policy.

The UI should show only a **Difference** panel:

```text
Experiment Difference

Baseline                  Candidate
HBM only                  HBM + CPU
CPU Cache: 0              CPU Cache: 100 GiB
Offload: disabled         Native OffloadingConnector
```

This is much easier to understand than two full configuration forms.

---

# 12. New Task — Step 3: Benchmark Plan

## Recommended benchmark preset for this guide

Use a high-level preset instead of forcing the user to enter all inference-perf fields.

### `Full Tiered Cache Evaluation` — recommended

Backend orchestrates three benchmark phases:

```text
Phase A  Quick Validation
Phase B  Shared-Prefix / Guide Reproduction
Phase C  Load / Capacity Sweep
```

### Why this is recommended

- Phase A validates the benchmark path quickly.
- Phase B proves cache eviction/reuse under a known high-cache workload.
- Phase C is needed to calculate maximum stable request rate and show where baseline/candidate saturate.

## User-facing fields

| Field | Control | Default |
|---|---|---|
| Benchmark preset | cards | Full Evaluation |
| Workload profile | select | guide-specific profile |
| Load plan | Auto / Custom | Auto |
| SLO profile | select | Default / Custom |
| Repeats | integer, Advanced | project default |
| Result name/tag | text | auto |

### SLO fields for Capacity Sweep

Expose only if the user chooses Custom:

- minimum success rate,
- maximum TTFT P99,
- optional maximum E2E P99.

**Maximum Stable Request Rate** should be defined as the highest offered request-rate stage that:

1. satisfies the configured success-rate SLO,
2. satisfies latency SLO(s), and
3. does not show sustained queue growth / overload during the measurement window.

The definition and thresholds must be saved in the run metadata and report.

---

# 13. Advanced workload fields

Keep behind **Advanced Workload**.

| Field | Maps to | Why it matters |
|---|---|---|
| Prefix groups | shared-prefix workload | unique cached working set |
| Prompts/group | reuse frequency | cache reuse opportunity |
| System/prefix length | shared prefix | recompute cost |
| Question length | unique input | per-request unique prefill |
| Output length | decode | TPOT/decode load |
| Request rate | load stage | saturation |
| Arrival pattern | Poisson/fixed | traffic shape |
| Duration | stage duration | measurement confidence |
| Concurrency | optional | client-side pressure |
| Warmup | warmup policy | cache state |
| Seed | random seed | reproducibility |

For the guide-shaped Qwen3-8B B60 example, the published report uses 15 prefix groups × 5 prompts, 4000-token system prefixes, 256-token questions, and 256-token outputs across 1.0–3.0 QPS stages. These should be exposed as a named preset rather than individually forcing users to type them.

---

# 14. New Task — Step 4: Review & Create

This page replaces the overwhelming final modal state with a concise summary.

## Left: experiment summary

```text
Environment
4× Intel B60

Serving
Qwen3-32B · vLLM · TP4 · 1 replica

Candidate
Native · HBM + 100 GiB CPU

Baseline
Auto-derived HBM-only

Routing
Standalone / EPP

Benchmark
Full Tiered Cache Evaluation
Guide workload + Capacity Sweep
```

## Right: quality/precheck preview

```text
✓ Guide-compatible profile
✓ 4 devices available for TP4
✓ CPU memory sufficient
✓ Monitoring available
✓ Baseline controlled
✓ Workload will exceed HBM capacity
```

Potential warning:

```text
△ Estimated working set does not exceed HBM capacity.
This workload may not exercise CPU offload enough to evaluate Tiered Cache.
```

## Actions

```text
[Back]
[Save Draft]
[Create & Deploy]
```

---

# 15. Task lifecycle after creation

A created task gets its own detail page.

Recommended task detail tabs:

```text
Overview | Deployment | Benchmark | Results | Report
```

Do not create separate Configuration/Validation tabs unless needed. Configuration belongs in Overview; validation belongs in Deployment. This keeps the tab count manageable.

## Global task status

```text
Draft
Prechecking
Deploying
Validating
Ready
Benchmarking
Analyzing
Completed
Failed
```

---

# 16. Task Detail — Overview

## Purpose

One-screen answer to:

- What is this task?
- What are baseline/candidate?
- What stage is it in?
- What was the last result?

## Show

### A. compact configuration summary

- cluster snapshot (read-only),
- model/runtime/TP/replica,
- baseline/candidate difference,
- routing mode,
- benchmark preset.

### B. lifecycle stepper

```text
Config ✓ → Deploy ✓ → Validate ✓ → Benchmark ● → Analyze ○ → Report ○
```

### C. completed-task headline KPIs

Only after valid results exist:

- Max Stable Request Rate delta,
- Throughput delta,
- TTFT P99 delta,
- Effective Prefix Hit delta (if available),
- Effective Cache Capacity,
- Success Rate.

No charts are necessary on this summary if the Results tab exists.

---

# 17. Deployment stage — backend precheck

Before creating resources, run deterministic preflight checks.

## No user inputs

The deployment uses the saved task config and cluster snapshot.

## Backend checks

| Category | Check |
|---|---|
| Cluster | API reachable |
| Accelerator | correct vendor/model discovered |
| Capacity | enough devices for replicas × TP |
| Host memory | enough safe RAM for CPU cache |
| Namespace | create/reuse allowed |
| CRDs | GAIE/inference resources present |
| Secret | HF token secret exists |
| Model | model/path compatible |
| Image | resolvable/pullable where feasible |
| Storage | StorageClass exists for FS tier |
| RWX | supported for FS tier |
| Gateway | selected provider available |
| Monitoring | Prometheus/metrics path available |

## Page presentation

Use a checklist, not a chart:

```text
Preflight
✓ Cluster reachable
✓ 4× Intel B60 available
✓ TP4 valid
✓ Host memory sufficient
✓ HF secret found
✓ Monitoring available
6 / 6 passed
```

If failure:

```text
✕ CPU memory requirement
Requested cache: 100 GiB
Safe allocatable host memory: 74 GiB

[Edit Task Configuration]
```

Do not start deployment if required prechecks fail.

---

# 18. Deployment stage — backend execution

Recommended state machine:

```text
PRECHECK
  ↓
INFRA_PREPARING
  ↓
ROUTER_DEPLOYING
  ↓
ROUTER_READY
  ↓
MODEL_DEPLOYING
  ↓
MODEL_LOADING
  ↓
MONITORING_READY
  ↓
VALIDATING
  ↓
READY
```

## Infrastructure preparation

Backend:

- create/reuse namespace,
- ensure required CRDs,
- bind existing secret references,
- create PVC for filesystem paths,
- wait for PVC `Bound`,
- validate existing Gateway or create guide-defined route resources as appropriate.

## Router deployment

### Standalone

Backend resolves:

```text
standalone router chart
EPP + Envoy sidecar
```

### Gateway

Backend resolves:

```text
gateway router chart
provider.name=<derived from selection>
HTTPRoute
```

## Model server deployment

Resolve the semantic config into the correct overlay/template:

```text
accelerator
+ runtime
+ connector
+ tier
+ infra provider
      ↓
resolved deployment profile
```

Example:

```text
Intel XPU + vLLM + Native + CPU
→ modelserver/xpu/vllm/native/cpu/base/
```

## Monitoring

Enable model-server/router metrics resources required for report evidence.

---

# 19. Deployment page UI

Do not stream every Kubernetes detail by default.

Use a progress timeline:

```text
Infrastructure    ✓  6s
Router            ✓  19s
Model Server      ●  Loading model
Monitoring        ○
Validation        ○
```

Runtime facts:

```text
Pods          3/3
Accelerator   4× B60
Model         Loading…
Endpoint      Pending
```

Expandable tools:

- View Logs
- View Kubernetes Resources
- View Generated YAML
- Download Resolved Config

---

# 20. Validation — deployment success means more than “Running”

Validation should have four levels.

## Level 1 — infrastructure readiness

Check:

- Pods Ready,
- Service Ready,
- Gateway/HTTPRoute ready if applicable,
- PVC Bound if applicable,
- monitoring endpoints scrapeable.

## Level 2 — endpoint resolution

### Standalone

Backend resolves EPP Service ClusterIP and stores:

```text
deployment.endpointUrl
benchmark.gatewayClass = epponly
```

### Gateway

Backend resolves Gateway address and stores matching gateway class.

These are backend runtime fields and never user inputs.

## Level 3 — inference smoke test

Send a minimal OpenAI-compatible completion request.

Pass criteria:

- endpoint reachable,
- HTTP success,
- model name matches,
- valid completion,
- TTFT observed,
- request completes.

UI:

```text
Inference
✓ API reachable
✓ Model matched
✓ Completion successful
TTFT 612 ms · E2E 0.91 s
```

## Level 4 — Tiered Cache functional validation

A successful completion does **not** prove offloading works.

Backend must send a cache-pressure/shared-prefix probe and inspect evidence.

### Evidence examples

- native vLLM: offload byte counters / connector metrics,
- LMCache: local CPU/storage metrics,
- filesystem: written cache blocks under mounted storage,
- runtime/server prefix-cache counters,
- EPP/cache index evidence where available.

UI:

```text
Tiered Cache
✓ HBM cache active
✓ CPU offload observed
✓ Offloaded bytes > 0
✓ Metrics available
```

Filesystem candidate:

```text
✓ PVC mounted
✓ Cache path writable
✓ KV data observed
```

---

# 21. Validation result / benchmark eligibility

The task should only become **Benchmark Ready** after required validation passes.

Use a compact health matrix:

| Component | State |
|---|---|
| Router | ✓ |
| Model Server | ✓ |
| Endpoint | ✓ |
| Inference | ✓ |
| HBM Cache | ✓ |
| CPU Offload | ✓ |
| Filesystem | N/A |
| Metrics | ✓ |

Then:

```text
Benchmark Ready
Tiered Prefix Cache functionality verified
```

---

# 22. Benchmark execution architecture

Once a task is Ready, Benchmark should not ask again for endpoint/model/namespace/gateway fields.

The run starts from:

```text
benchmarkRun.deploymentId
```

Backend resolves:

```text
namespace
endpoint URL
gateway class
model
runtime
benchmark harness
```

and executes the equivalent of the guide's `llmdbenchmark + inference-perf` flow.

## Backend benchmark pipeline

```text
Resolve deployment runtime state
        ↓
Render workload
        ↓
Prepare benchmark workspace/PVC
        ↓
Launch llmdbench harness
        ↓
Run inference-perf
        ↓
Scrape Prometheus / resource evidence
        ↓
Collect raw results
        ↓
Analyze
        ↓
Persist normalized metrics
        ↓
Generate report model
```

---

# 23. Benchmark tab — before run

Show the already-saved benchmark plan instead of a second giant form.

```text
Full Tiered Cache Evaluation

Phase A  Quick Validation
Phase B  Shared Prefix Stress
Phase C  Capacity Sweep

Baseline   HBM only
Candidate  HBM + 100 GiB CPU
```

Actions:

```text
[Run]
[Edit Benchmark Plan]
```

Editing reopens the Step 3 benchmark-plan form, not the entire New Task wizard.

---

# 24. Benchmark live UI

Keep live telemetry light.

## Header numbers

```text
Current offered rate    2.0 req/s
Requests completed      838 / 1250
Success rate            99.8%
Current stage           Candidate · 2.0 QPS
```

## Three default live charts

### Chart 1 — Throughput over time

**Line chart**

- X = elapsed time
- Y = throughput tokens/s

### Chart 2 — TTFT P99 over time

**Line chart**

- X = elapsed time
- Y = TTFT P99

### Chart 3 — Queue depth over time

**Line chart**

- X = elapsed time
- Y = queue depth

Do not show 10+ live plots. Full analysis belongs in Results.

---

# 25. Benchmark validity gates

Before calling a result a valid Tiered Prefix Cache evaluation, automatically check:

## Experiment parity

- same model,
- same TP,
- same replicas,
- same runtime version/image,
- same workload,
- same load stages,
- same prompt/output lengths,
- same seed/warmup policy.

## Cache-pressure validity

For CPU-tier evaluation, ideally:

```text
Working Set > HBM capacity
```

and the candidate should demonstrate actual offload activity.

If the purpose is specifically “working set fits in HBM + CPU”, also verify/estimate that relationship and report it.

## Runtime validity

- enough successful requests,
- metrics collection complete enough,
- no deployment restart during the run unless explicitly part of the experiment,
- baseline/candidate run statuses comparable.

## Important result state

If the workload never causes meaningful HBM pressure, mark the result:

```text
INCONCLUSIVE FOR TIERED CACHE VALUE
Reason: working set did not exceed HBM / offload not observed
```

Do not incorrectly conclude that CPU offload has no benefit.

---

# 26. Results information architecture

Recommended Results tab:

```text
Results
 ├─ Overview
 ├─ Performance
 ├─ Cache
 ├─ Resources
 └─ Diagnostics
```

This can be secondary tabs inside the Results page.

---

# 27. Results — Overview

## Header

Always display the experiment arms:

```text
Baseline
HBM Only

VS

Candidate
HBM + CPU 100 GiB
vLLM Native OffloadingConnector
```

## Six headline KPI cards

| KPI | Why it belongs on Overview |
|---|---|
| Maximum Stable Request Rate | capacity / saturation value |
| Throughput TPS | serving output capacity |
| TTFT P99 | prefix-cache value at the user-facing tail |
| Effective Prefix Hit Rate | mechanism evidence, if available |
| Effective Cache Capacity | configured capacity gain |
| Success Rate | prevents misleading performance wins |

Example layout:

```text
Stable Rate    Throughput    TTFT P99    Prefix Hit    Cache Capacity    Success
+39%           +31%          -62%        +37 pp        3.0×              99.8%
```

## Overview chart A — Throughput vs offered load

**Line chart**

- X = offered request rate
- Y = actual throughput TPS
- series = Baseline, Candidate

Shows saturation and capacity gain.

## Overview chart B — TTFT P99 vs offered load

**Line chart**

- X = offered request rate
- Y = TTFT P99
- series = Baseline, Candidate

Shows where baseline tail latency starts exploding and whether tiered cache pushes that point outward.

## Overview chart C — Working Set vs Cache Capacity

**Horizontal bar chart**

Categories:

- Working Set
- HBM Capacity
- HBM + CPU Capacity
- HBM + CPU + FS Capacity, if relevant

This visually explains why offloading matters before users inspect detailed cache metrics.

---

# 28. Working-set calculation and presentation

Working Set must carry a data-quality label.

## Observed

If runtime telemetry provides unique live cache blocks/bytes:

```text
Observed Working Set
```

## Derived / estimated

If calculated from workload geometry and cache block size:

```text
Estimated Working Set
```

Do not present an estimate as an observed runtime fact.

Suggested normalized metric schema:

```yaml
metric: cache.working_set_bytes
value: 105656195072
unit: bytes
quality: estimated
source: workload-derived
```

---

# 29. Results — Performance

## 29.1 Latency percentiles

Metrics:

```text
TTFT  P50 / P90 / P99
TPOT  P50 / P90 / P99
E2E   P50 / P90 / P99
```

### Chart

Use **one grouped bar chart** with metric tabs:

```text
[TTFT] [TPOT] [E2E]

X = P50 / P90 / P99
Series = Baseline / Candidate
```

This avoids three nearly identical charts.

TTFT is primary for Tiered Prefix Cache. TPOT is supporting evidence: a large TTFT gain with relatively stable TPOT is consistent with reduced prefill/recompute rather than a decode-only change.

## 29.2 Throughput vs load

**Line chart**

- X = offered request rate
- Y = throughput TPS
- Baseline vs Candidate.

## 29.3 Success rate vs load

**Line chart**

- X = offered request rate
- Y = successful requests %
- add SLO reference line.

## 29.4 Queue depth vs load

**Line chart**

- X = offered request rate
- Y = queue depth
- Baseline vs Candidate.

Queue depth should not be a headline KPI card. Its role is to explain saturation and TTFT tail growth.

---

# 30. Maximum Stable Request Rate

This KPI requires a load sweep; it cannot be reliably produced from a single workload point.

## Definition stored with every run

```text
Maximum Stable Request Rate = highest offered request-rate stage where:
- success rate >= configured SLO
- TTFT P99 <= configured SLO
- optional E2E P99 <= configured SLO
- queue does not show sustained overload growth
```

Report the exact criteria next to the result.

Example:

```text
Max Stable Rate
Baseline   1.5 req/s
Candidate  2.0 req/s
Gain       +33.3%

SLO: success ≥ 99%, TTFT P99 ≤ 30 s
```

Do not publish a “stable rate” without the SLO definition.

---

# 31. Results — Cache

This is the most important difference between a normal LLM benchmark and a Tiered Prefix Cache benchmark.

Organize into four blocks:

```text
Capacity
Hit Behavior
Movement
Utilization
```

---

# 32. Cache — Capacity

## Small cards

- Working Set
- HBM capacity
- CPU capacity
- Filesystem capacity, if present
- Effective configured capacity

## Chart

Reuse **Working Set vs Cache Capacity horizontal bar chart**.

## Derived metrics

```text
Working Set / HBM Capacity
Working Set / Effective Capacity
Effective Capacity / HBM Capacity
```

These ratios tell whether the experiment is actually in the regime where tiering should matter.

---

# 33. Cache — Hit behavior

A single `Prefix Cache Hit Rate` is insufficient when tier-level telemetry is available.

Preferred metrics:

```text
HBM Hit Rate
CPU Tier Hit Rate
Filesystem Hit Rate
Miss Rate
Effective Prefix Hit Rate
```

Where meaningful:

```text
Effective Prefix Hit = HBM Hit + CPU Hit + FS Hit
```

## Chart

Use **100% stacked bar chart**:

```text
               HBM Hit    CPU Hit    FS Hit    Miss
Baseline       ████████                         ███████
Candidate      ███████    ███████               ███
```

Only two bars: Baseline and Candidate.

## Metric availability caveat

Do not assume all backends expose tier-specific hit rate. The router/runtime telemetry may expose overall match/hit information without a clean HBM-vs-CPU breakdown in every path.

Schema should therefore make tier fields optional:

```yaml
cacheHit:
  overall: ...
  hbm: optional
  cpu: optional
  filesystem: optional
```

If tier-level hit telemetry is unavailable, fall back to:

- overall Prefix Hit Rate,
- Offloaded/Restored Bytes,
- CPU cache usage,
- Working Set vs Capacity,
- TTFT/throughput benefit.

Never fabricate CPU hit rate by inference.

---

# 34. Cache — Movement

Metrics:

- HBM eviction count, if available,
- Offloaded bytes,
- Restored bytes,
- Offload bandwidth,
- Restore bandwidth,
- transfer/event count where available.

## Compact cards

```text
Offloaded    72 GiB
Restored     51 GiB
Evictions    18.2k
```

## Chart

If time-series data exists, use **one line chart**:

- X = time
- series = Offload GB/s, Restore GB/s.

If only cumulative counters exist, show compact cards and a cumulative line rather than pretending to have instantaneous bandwidth.

---

# 35. Cache — Utilization

Current values are better shown as progress bars than full charts:

```text
HBM Cache   ███████████████████░ 96%
CPU Cache   ████████████░░░░░░░ 63%
FS Cache    N/A
```

For runtime history, optionally show:

**Line chart**

- X = time
- HBM utilization %
- CPU cache utilization %

Use percentages on the same chart to avoid mixed units.

---

# 36. Results — Resource Evidence

The purpose is not to create a generic Grafana clone. Only show resource signals that explain benchmark behavior.

## Accelerator

- accelerator utilization,
- HBM used / capacity,
- optional memory bandwidth / engine metrics if available.

## CPU

- host memory used,
- CPU cache used,
- CPU utilization.

## Transfer path

- PCIe/interconnect transfer rate if available,
- offload/restore transfer metrics.

## Filesystem, when enabled

- cache bytes stored,
- read bandwidth,
- write bandwidth,
- latency if available.

## Router

- queue depth,
- request rate,
- routing errors.

## UI

Use one chart area with resource tabs:

```text
[Accelerator] [Memory] [Transfer] [Router] [Storage]
```

Each view uses a **time-series line chart**.

Avoid rendering five charts at once.

---

# 37. Tiered Cache trade-off analysis

The original idea “does CPU offload capacity benefit exceed latency cost?” should be retained, but not represented as an opaque score.

## Present a transparent impact panel

```text
Tiered Cache Impact

Capacity              6.85 → 26.85 GiB   +292%
Effective Prefix Hit  42% → 79%          +37 pp
TTFT P99              52s → 22s          -58%
Max Stable Rate       1.5 → 2.0 req/s    +33%
TPOT P99              31 → 32 ms         +3%
Restore Traffic       51 GiB

Verdict: Positive
```

## Verdict values

```text
Positive
Neutral
Negative
Inconclusive
```

## Verdict logic

Do not use an undocumented weighted score.

A positive verdict should require:

- benchmark validity gates passed,
- candidate improves the selected objective/SLO at matched load or increases stable capacity,
- no unacceptable success-rate regression,
- decode/transfer overhead remains within configured tolerance.

If restore latency is not directly observable, state that explicitly. Do not invent a restore-latency number from aggregate TTFT.

---

# 38. Diagnostics

Use this page for failures and edge behavior.

## Timeline

```text
14:31 benchmark started
14:32 HBM utilization >95%
14:32 CPU offload observed
14:34 baseline queue depth rising
14:35 baseline TTFT SLO exceeded
14:36 candidate still stable
```

## Error categories

Use **horizontal bar chart**:

```text
Timeout
HTTP 5xx
HTTP 429
Client error
Validation error
```

## Additional raw access

- harness logs,
- model-server logs,
- router logs,
- K8s events,
- raw metrics.

Keep raw text collapsed by default.

---

# 39. Report generation — purpose

The final benchmark result must be exportable as a **complete report**, not merely a table of latency and throughput.

The published Qwen3-8B/B60 report is useful as a compact reproduction record, but it only includes:

- basic hardware/model/cache setup,
- workload geometry,
- GPU and CPU cache capacity,
- working-set size,
- per-stage Mean/P90 TTFT,
- Mean/P90 E2E,
- throughput,
- reproduction workload.

A production-quality Evaluate report should add benchmark validity, stable-capacity analysis, success/error behavior, TPOT, cache behavior, offload evidence, queue/resource evidence, comparison controls, reproducibility metadata, and a transparent conclusion.

The richer gpt-oss/H100 official report already shows that llm-d reports can include successful requests/sec, multiple token-throughput metrics, TPOT, internal GPU hit rate, external CPU-offload hit rate, and per-stage results. The proposed report below generalizes and extends this into a consistent product report schema.

---

# 40. Final report structure

Recommended export formats:

- **HTML** — best interactive/viewable report,
- **PDF** — shareable snapshot,
- **Markdown** — repository / engineering artifact,
- **JSON** — canonical machine-readable report model.

Generate all human-readable formats from a canonical `report.json` rather than independently computing metrics in each renderer.

---

# 41. Report Section 1 — Executive Summary

## Include

- Task name / run ID / timestamp
- Model
- Hardware / accelerator count
- Runtime
- Candidate cache topology
- Baseline topology
- Workload preset
- Benchmark validity status
- Overall verdict

## Headline KPI table/cards

- Max Stable Request Rate
- Throughput TPS
- TTFT P99
- E2E P99
- Effective Prefix Hit Rate, if available
- Effective Cache Capacity
- Success Rate

## Charts

1. Throughput vs offered load — line
2. TTFT P99 vs offered load — line
3. Working Set vs Cache Capacity — horizontal bar

## One-paragraph conclusion

Automatically generated from observed metrics, for example:

```text
Under a workload whose cache working set exceeded accelerator HBM, CPU offloading extended effective cache capacity and preserved reusable prefixes. The candidate sustained a higher request rate before queue/TTFT saturation while maintaining the configured success-rate SLO. Gains were concentrated in TTFT rather than decode latency, consistent with reduced prefill recomputation.
```

Only claim mechanisms supported by collected evidence.

---

# 42. Report Section 2 — Test Environment

## Read-only Cluster snapshot

- cluster ID/name,
- Kubernetes version,
- provider,
- node count used,
- accelerator vendor/model/count,
- host CPU/memory relevant to offload,
- storage backend when relevant.

The report records this metadata, but Evaluate does not configure it.

## Software

- llm-d commit/tag/version,
- llm-d-benchmark version/commit,
- model server version,
- container image digest/tag,
- connector version,
- router/EPP version,
- inference-perf version,
- relevant driver/runtime version if available.

This is a major reproducibility improvement over a minimal results table.

---

# 43. Report Section 3 — Experiment Configuration

Use a baseline/candidate **diff table**, not two giant manifests.

| Parameter | Baseline | Candidate |
|---|---|---|
| Model | same | same |
| Runtime | vLLM | vLLM |
| Replicas | 1 | 1 |
| TP | 4 | 4 |
| Cache topology | HBM only | HBM + CPU |
| CPU cache | 0 | 100 GiB |
| Connector | disabled | Native OffloadingConnector |
| Routing | same | same |

Also record:

- namespace,
- endpoint topology,
- gateway class,
- generated deployment config hash.

Do not put endpoint/gateway runtime parameters in the user-facing configuration form; they belong here as resolved metadata.

---

# 44. Report Section 4 — Benchmark Methodology

Include:

## Workload

- workload profile name,
- prefix groups,
- prompts/group,
- prefix length,
- unique question length,
- output length,
- total requests,
- streaming mode,
- multi-turn mode.

## Load

- arrival pattern,
- each request-rate stage,
- stage duration,
- concurrency if relevant,
- warmup,
- seed,
- repeats.

## SLO / stable-rate definition

Include the exact definition used for Maximum Stable Request Rate.

## Cache-state methodology

Record whether:

- cache was reset between arms/runs,
- warm cache was intentional,
- baseline and candidate started from equivalent state.

This prevents accidental prefix-cache warm-state bias.

---

# 45. Report Section 5 — Deployment & Validation Evidence

A short pass/fail table:

| Check | Baseline | Candidate |
|---|---|---|
| Pods ready | ✓ | ✓ |
| Endpoint smoke test | ✓ | ✓ |
| Correct model | ✓ | ✓ |
| Metrics collection | ✓ | ✓ |
| HBM cache active | ✓ | ✓ |
| CPU offload observed | N/A | ✓ |
| FS cache writes | N/A | N/A/✓ |

Include validation timestamps and major warnings.

This proves the benchmark ran against the intended topology.

---

# 46. Report Section 6 — Workload Cache Pressure

This section should appear **before performance results** because it establishes why Tiered Cache is relevant.

## Include

- Working Set size
- HBM cache capacity
- CPU cache capacity
- FS capacity if relevant
- Working Set / HBM ratio
- Working Set / Effective Cache ratio

## Chart

**Horizontal bar: Working Set vs Capacity**

## Validity statement

Example:

```text
The estimated working set was 1.97× the HBM cache, ensuring HBM-only serving experienced eviction pressure. The working set remained within HBM + CPU capacity, making this a suitable test of CPU-tier retention.
```

Only state this if true.

---

# 47. Report Section 7 — Performance Results

## Table by load stage

For every target rate:

- successful request rate,
- success rate,
- error rate,
- throughput TPS,
- TTFT P50/P90/P99,
- E2E P50/P90/P99,
- TPOT P50/P90/P99,
- queue depth summary.

Do not limit the report to mean/P90 if P99 is collected.

## Charts

1. Throughput vs offered load — line
2. TTFT P99 vs offered load — line
3. E2E P99 vs offered load — line or metric toggle with TTFT
4. Success rate vs offered load — line
5. Queue depth vs offered load — line
6. Latency percentile grouped bar at selected representative/stable load

Avoid duplicating all percentile charts for every load stage; provide the full table plus a concise representative visualization.

---

# 48. Report Section 8 — Stable Capacity / Saturation

Include:

```text
Baseline maximum stable request rate
Candidate maximum stable request rate
Absolute delta
Percentage delta
SLO definition
First failing condition per arm
```

Example interpretation:

```text
Baseline first violated the TTFT P99 SLO at 2.0 QPS while queue depth grew continuously. The CPU-offload candidate remained within SLO at 2.0 QPS and saturated at the next tested stage.
```

This section is one of the clearest production-facing demonstrations of guide value.

---

# 49. Report Section 9 — Cache Behavior

## Capacity

- HBM used/capacity,
- CPU cache used/capacity,
- FS usage/capacity,
- effective capacity.

## Hit behavior

Preferred:

- HBM hit rate,
- CPU hit rate,
- FS hit rate,
- miss rate,
- effective hit rate.

Fallback:

- overall hit rate,
- internal/external hit counters,
- offload/restore evidence.

## Movement

- HBM evictions,
- offloaded bytes,
- restored bytes,
- offload/restore rate when available.

## Charts

1. 100% stacked bar — HBM/CPU/FS/Miss, when tier data is available
2. Cache utilization over time — line
3. Offload/restore transfer over time — line

---

# 50. Report Section 10 — Resource Evidence

Include aligned time windows for:

- accelerator utilization,
- HBM usage,
- CPU memory / CPU cache usage,
- CPU utilization,
- queue depth,
- transfer bandwidth,
- filesystem I/O if enabled.

## Recommended visualization

Use 2–4 compact time-series charts in the exported report, not every Prometheus metric.

Suggested report charts:

1. HBM + CPU cache utilization over time
2. Accelerator utilization over time
3. Queue depth over time
4. FS/transfer I/O when relevant

---

# 51. Report Section 11 — Capacity Benefit vs Latency Cost

This is the explicit business/engineering answer to “is CPU offload worth it?”

## Capacity benefit

- HBM capacity
- additional CPU/FS capacity
- effective capacity multiplier
- working-set coverage

## Performance benefit

- TTFT P99 improvement at matched load
- E2E improvement
- stable-rate improvement
- miss/hit improvement

## Cost / regression

- TPOT delta
- low-load latency delta
- restore bandwidth / transfer cost
- CPU memory consumption
- filesystem overhead if present

## Verdict

```text
Positive / Neutral / Negative / Inconclusive
```

State the exact reasoning; do not output a mystery score.

---

# 52. Report Section 12 — Reliability & Errors

Include:

- total requests,
- successful requests,
- success rate,
- error rate,
- error categories,
- retries,
- timeouts,
- pod restarts during benchmark,
- benchmark/harness failures.

## Chart

**Horizontal bar chart** for errors by category.

---

# 53. Report Section 13 — Findings & Recommendation

Auto-generate a concise engineering conclusion with three parts:

## Finding

What changed?

## Mechanism evidence

Why do we believe Tiered Cache caused it?

## Recommendation

Examples:

```text
Enable CPU offload for this workload because the active prefix working set exceeds HBM and repeated prefixes benefit from retention in host memory.
```

or

```text
No production recommendation can be made because the workload did not create enough HBM eviction pressure; rerun with a larger prefix working set.
```

Do not recommend based solely on a throughput delta without cache evidence.

---

# 54. Report Section 14 — Limitations

Automatically record material limitations:

- missing tier-level hit telemetry,
- working set is estimated rather than observed,
- only one run/no repeated-run variance,
- insufficient load stages,
- cache reset status unknown,
- filesystem metrics unavailable,
- benchmark did not reach saturation,
- different software/image versions between arms,
- monitoring gaps.

A report with explicit limitations is more trustworthy than a table with unexplained numbers.

---

# 55. Report Section 15 — Reproducibility

Include downloadable / linked artifacts:

- resolved task configuration,
- generated deployment YAML / Helm values / Kustomize refs,
- Baseline/Candidate diff,
- benchmark workload YAML,
- exact load plan,
- report JSON,
- raw inference-perf output,
- normalized result CSV/JSON,
- Prometheus evidence snapshot/query definitions,
- software versions/commits,
- run IDs,
- timestamps.

The report should expose a **Reproduce** command/config bundle where practical.

---

# 56. Report canonical data model

Recommended high-level schema:

```yaml
report:
  metadata:
    taskId:
    runIds:
    createdAt:
    status:
    validity:
  environment:
    clusterSnapshot:
    hardware:
    software:
  experiment:
    baseline:
    candidate:
    diff:
  validation:
    baseline:
    candidate:
  workload:
    profile:
    sharedPrefixGeometry:
    loadPlan:
    slo:
  results:
    headline:
    stages:
    latency:
    throughput:
    reliability:
    saturation:
  cache:
    workingSet:
    capacity:
    hitBehavior:
    movement:
    utilization:
  resources:
    accelerator:
    cpu:
    transfer:
    storage:
    router:
  analysis:
    tradeoff:
    verdict:
    findings:
    limitations:
  artifacts:
    resolvedConfig:
    workloadYaml:
    rawResults:
    evidence:
```

---

# 57. Metric provenance / quality

Every important metric should know where it came from.

Recommended fields:

```yaml
metric:
  name: cache.working_set_bytes
  value: 98400
  unit: tokens
  source: workload-derived
  quality: estimated
  scope: candidate
  stage: 2.0qps
  timestampRange: ...
```

Quality values:

```text
observed
calculated
derived
estimated
unavailable
```

UI/report can display tiny badges only when helpful:

```text
Working Set 98.4K tokens   Estimated
Offloaded 72 GiB           Observed
```

---

# 58. Data source mapping

| Metric | Preferred source |
|---|---|
| TTFT / TPOT / E2E | inference-perf |
| Successful requests | inference-perf |
| Throughput TPS | inference-perf |
| Offered request rate | workload/harness |
| Queue depth | router/model Prometheus |
| Prefix hit | vLLM/router/connector metric depending path |
| HBM cache usage | model-server metrics |
| CPU cache usage | connector/runtime metrics |
| Offload bytes | vLLM/LMCache connector metrics |
| Restore bytes | connector metrics where available |
| Working set | runtime telemetry or workload-derived |
| FS usage | filesystem/PVC/connector metrics |
| Accelerator utilization | Prometheus/device exporter |
| Host memory | node/pod metrics |

Do not assume all sources exist on every backend. The normalized schema must support `unavailable`.

---

# 59. Page-to-stage summary

| Stage | Location | User input | Backend work | Main UI |
|---|---|---|---|---|
| Task list | Evaluate landing | none | list/query tasks | cards/table |
| Recommend | New Task Step 1 | task name, goal | read cluster, resolve presets | recommendation card |
| Configure | Step 2 | model/runtime/cache/routing | compatibility + semantic mapping | grouped cards + topology diagram |
| Benchmark plan | Step 3 | preset, SLO/load optional | render benchmark plan | preset cards + advanced collapse |
| Review | Step 4 | confirm only | preflight preview, baseline derivation | diff + readiness checklist |
| Precheck | Deployment | none | hard validation | checklist |
| Deploy | Deployment | none | Helm/Kustomize/PVC/router/model/metrics | progress stepper |
| Validate | Deployment | none | endpoint/inference/offload probes | health matrix |
| Benchmark run | Benchmark | Run/Rerun | harness + metrics + artifacts | 3 live line charts |
| Analyze | Results | filters only | normalize/derive/compare | KPI + charts |
| Report | Report | export format | render canonical report | preview/download |

---

# 60. User-facing vs backend-derived parameter summary

## User-facing

```text
Task name
Evaluation goal/preset
Model
Runtime
Replicas
TP (Advanced)
Cache architecture
Cache backend
CPU cache size
Filesystem/storage options when needed
Routing mode
Gateway provider when needed
Benchmark preset
Custom SLO/load/workload fields when needed
```

## Read-only from Cluster

```text
Provider
Kubernetes version
Accelerator type/count
Host memory
StorageClasses/RWX
Gateway availability
Monitoring availability
Topology/resource metadata
```

## Backend-derived

```text
INFRA_PROVIDER
MODEL_SERVER internal mapping
CONNECTOR internal mapping
VARIANT
PROVIDER_NAME
GATEWAY_CLASS
ENDPOINT_URL
Helm chart
Kustomize overlay
Service/Gateway address
PVC mount path
namespace resource wiring
monitoring manifests
lruCapacityPerServer-derived settings where applicable
benchmark workspace/runtime path
```

The user should never have to understand these values to complete a normal Tiered Prefix Cache evaluation.

---

# 61. Recommended chart inventory — UI load control

Do not render every metric as a chart.

## Overview — max 3 charts

| Chart | Type |
|---|---|
| Throughput vs Request Rate | Line |
| TTFT P99 vs Request Rate | Line |
| Working Set vs Cache Capacity | Horizontal bar |

## Performance

| Chart | Type |
|---|---|
| TTFT/TPOT/E2E percentile switcher | Grouped bar |
| Throughput vs Load | Line |
| Success Rate vs Load | Line |
| Queue Depth vs Load | Line |

## Cache

| Chart | Type |
|---|---|
| Hit tier breakdown | 100% stacked bar |
| Cache utilization over time | Line |
| Offload / Restore | Line |
| Current HBM/CPU/FS use | Progress bars, not chart |

## Resources

Use one reusable time-series chart area with tabs.

## Diagnostics

| Chart | Type |
|---|---|
| Errors by type | Horizontal bar |

This design keeps the default page visually dense enough to be useful but avoids becoming a Grafana dashboard.

---

# 62. What the official compact B60 report is missing and this design adds

| Area | Compact B60 report | Proposed Evaluate report |
|---|---:|---:|
| Hardware/model | Yes | Yes + full software/runtime snapshot |
| Workload geometry | Yes | Yes |
| Working-set vs HBM | Yes | Yes + validity visualization |
| TTFT | Mean/P90 | P50/P90/P99 + load curves |
| E2E | Mean/P90 | P50/P90/P99 |
| TPOT | No | Yes |
| Throughput | Yes | Yes + saturation curve |
| Success/error | No | Yes |
| Maximum stable rate | No | Yes, with explicit SLO |
| Queue depth | No | Yes |
| Prefix hit | No | Yes when telemetry supports it |
| CPU-tier hit | No | Yes when observed |
| Offloaded/restored bytes | No | Yes |
| HBM/CPU utilization | No | Yes |
| Resource evidence | No | Yes |
| Deployment validation | No | Yes |
| Baseline parity controls | implicit | explicit |
| Cache-state/warmup policy | limited | explicit |
| Trade-off verdict | No | transparent Positive/Neutral/Negative/Inconclusive |
| Limitations | No | Yes |
| Raw/reproducibility artifacts | workload only | full bundle |

---

# 63. Recommended default user journey

A normal user on an already-configured B60 cluster should experience approximately this:

```text
Evaluate
  ↓
New Task
  ↓
“Recommended for 4× B60”
[Use Recommended]
  ↓
Candidate Config
Qwen3-32B / vLLM / TP4
HBM + CPU 100 GiB
Standalone
  ↓
Benchmark Plan
Full Tiered Cache Evaluation
  ↓
Review
Baseline auto-generated
Compatibility all green
  ↓
Create & Deploy
  ↓
Deployment timeline
  ↓
Endpoint + inference + offload validation
  ↓
Benchmark Ready
  ↓
Quick validation
  ↓
Shared-prefix stress
  ↓
Capacity sweep
  ↓
Results
Performance + Cache + Resources
  ↓
Generate Report
```

For the recommended path, the user should make only a handful of meaningful decisions. Everything else should be derived.

---

# 64. Final design principle

The Evaluate product should not be a graphical wrapper around shell variables.

It should translate:

```text
User intent
   ↓
Guide-aware recommendation
   ↓
Validated semantic configuration
   ↓
Resolved llm-d/Kubernetes deployment
   ↓
Functional verification
   ↓
Controlled baseline/candidate benchmark
   ↓
Mechanism-backed result
   ↓
Reproducible report
```

The most important product distinction for Tiered Prefix Cache is that the final report must prove both:

1. **the performance outcome** — TTFT / throughput / stable capacity, and
2. **the cache mechanism** — working-set pressure, cache capacity, hits/offload/utilization.

Without both, the benchmark can show that two deployments behaved differently, but cannot convincingly show that Tiered Prefix Cache created the improvement.

---

# 65. Source references

- llm-d Tiered Prefix Cache guide: https://github.com/llm-d/llm-d/tree/main/guides/tiered-prefix-cache
- Qwen3-8B Intel B60 benchmark report: https://github.com/llm-d/llm-d/blob/main/guides/tiered-prefix-cache/benchmark-results/vllm-qwen3-8b-b60-xpu.md
- gpt-oss-120B H100 benchmark report: https://github.com/llm-d/llm-d/blob/main/guides/tiered-prefix-cache/benchmark-results/vllm-gpt-oss-120b-h100.md
- Tiered Prefix Cache foundation: https://github.com/llm-d/llm-d/blob/main/docs/well-lit-paths/foundations/tiered-prefix-cache.md
