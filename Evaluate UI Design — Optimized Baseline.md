# Evaluate UI Design — Optimized Baseline

> Scope: product and backend design for evaluating the llm-d `optimized-baseline` guide in the existing **Evaluate** experience.
>
> Assumption: **Cluster is configured on a separate Cluster page.** Evaluate consumes the selected cluster's discovered runtime/resource metadata and does not ask users to reconfigure the cluster.
>
> This document intentionally focuses only on the Optimized Baseline path: approximate prefix-cache affinity + token-load-aware routing for a single aggregated model-server pool.

---

# 1. Product goal

The Optimized Baseline Evaluate experience should answer six questions, in order:

1. **What stack am I evaluating?** — model, model server, accelerator, replicas, TP, router topology.
2. **Is this deployment compatible with the selected cluster?** — devices, model/runtime path, Gateway, monitoring, calibration.
3. **Is the optimized routing policy actually active?** — correct EPP plugins, model-server discovery, request routing, metrics.
4. **Does the policy outperform blind service-level routing?** — same model-server fleet and workload, routing is the controlled variable.
5. **Why does it outperform?** — prefix locality is preserved without allowing individual endpoints to remain overloaded.
6. **Can the result be reproduced and reused as the performance baseline for later experiments?** — export environment, resolved configuration, workload, metrics, and artifacts.

The main causal story is:

```text
Incoming requests
       ↓
Approximate prefix knowledge from request history
       +
Per-endpoint in-flight token load
       ↓
Prefix-cache affinity filter
       ↓
Prefer endpoints likely to reuse the prompt prefix
       ↓
Saturation-aware override when sticky endpoints become too expensive
       ↓
Token-load scorer ranks the remaining endpoints
       ↓
Request lands on an endpoint with useful locality and acceptable load
       ↓
Less repeated prefill + less pathological queueing
       ↓
Lower TTFT tail + higher stable throughput
```

A valid Optimized Baseline benchmark is **not complete** if it shows only TTFT and throughput. It must also show the two intermediate mechanisms:

```text
Cache locality evidence
        +
Load distribution evidence
        ↓
Performance result
```

---

# 2. What Optimized Baseline actually is

Optimized Baseline is the recommended out-of-the-box llm-d routing policy for a conventional, single model-server pool.

Its current routing data path is:

```text
Request
  │
  ├───────────────▶ approx-prefix-cache-producer
  │                        │
  │                        ▼
  │                 estimated prefix match
  │
  └───────────────▶ inflight-load-producer
                           │
                           ▼
                    endpoint token load
                           │
             ┌─────────────┴──────────────┐
             │                            │
             ▼                            ▼
 prefix-cache-affinity-filter       token-load-scorer
             │                            │
             └─────────────┬──────────────┘
                           ▼
                    endpoint selection
                           ▼
                    model-server pod
```

The routing policy has two objectives:

- **Locality:** keep requests with reusable prefixes on endpoints expected to still hold those prefixes.
- **Load:** avoid creating an overloaded sticky endpoint while other endpoints have meaningful capacity.

These objectives must always be analyzed together.

---

# 3. What Optimized Baseline is not

Do not build the UX as a generic “server tuning” page.

The main experiment variable is **request routing**, not arbitrary vLLM flags.

Do not define the value of this guide as:

```text
more GPU memory
more cache capacity
separate request phases
exact engine KV residency tracking
```

Those are not required to explain this guide's core mechanism.

For this path, the essential question is:

> Can a router use approximate prefix locality and current token load to choose a better endpoint than a blind Kubernetes Service?

---

# 4. Current upstream reference implementation

The product should model the current guide rather than inventing a new reference topology.

## 4.1 Reference model-server topology

Current NVIDIA GPU / vLLM reference:

```text
Model             Qwen/Qwen3-32B
Model server      vLLM
Replicas          8
TP per replica    2
GPU / replica     2
Total GPUs        16
Reference GPU     H100 80 GB
```

Logical topology:

```text
                    llm-d Router / EPP
                           │
          ┌────────────────┼────────────────┐
          │                │                │
          ▼                ▼                ▼
      vLLM Pod 1       vLLM Pod 2       ... Pod 8
        TP=2             TP=2               TP=2
       2 GPUs            2 GPUs              2 GPUs
```

All model-server endpoints are symmetric in the reference path.

## 4.2 Current vLLM server arguments

Reference model-server command:

```text
vllm serve Qwen/Qwen3-32B
  --disable-access-log-for-endpoints=/health,/metrics,/v1/models
  --tensor-parallel-size=2
```

The current reference deployment requests/limits two NVIDIA GPUs per pod and uses shared-memory plus compile/cache volumes.

## 4.3 Supported deployment dimensions

The guide exposes multiple accelerator/model-server paths.

User-facing semantic dimensions should include:

```text
Accelerator family
  NVIDIA GPU
  AMD GPU
  Intel XPU
  TPU v6
  TPU v7
  CPU

Model server
  vLLM
  SGLang
  TensorRT-LLM where a compatible guide path exists

Infrastructure provider
  base
  GKE where supported
```

The product should discover valid combinations from the guide compatibility matrix instead of allowing arbitrary invalid cross-products.

## 4.4 Current router pipeline

Current router plugin set:

```yaml
plugins:
  - type: approx-prefix-cache-producer
  - type: inflight-load-producer
  - type: prefix-cache-affinity-filter
  - type: token-load-scorer

schedulingProfiles:
  - name: default
    plugins:
      - pluginRef: prefix-cache-affinity-filter
      - pluginRef: token-load-scorer
```

The product should treat this as the **Optimized Baseline policy identity**.

If one of these required plugins is missing, the deployment must not be labeled “Optimized Baseline Ready.”

## 4.5 `peakPrefillThroughput`

The prefix-cache-affinity filter uses a hardware/model/runtime-specific prefill-throughput value to translate endpoint in-flight token pressure into a TTFT estimate for its saturation gate.

Reference value:

```text
Qwen3-32B
H100 80 GB
vLLM
TP=2
chunk size = 8192
peakPrefillThroughput = 15928 tokens/s
```

Calibration formula:

```text
peakPrefillThroughput
  = CHUNK_SIZE / median(cache-miss TTFT)
```

This value must be remeasured when material serving characteristics change, especially:

- accelerator,
- model,
- model-server engine,
- tensor parallelism,
- max batched token chunk size,
- quantization or other changes that materially change prefill throughput.

---

# 5. The most important experiment-design improvement

The upstream report correctly compares:

```text
Stock Kubernetes Service
vs
llm-d Optimized Baseline
```

That proves the **complete routing solution** has value.

For Evaluate, use a deeper ablation when the user selects **Full Evaluation**.

Recommended arms:

```text
Arm A — Kubernetes RR
Arm B — Load-only
Arm C — Affinity policy only
Arm D — Full Optimized Baseline
```

This answers three different questions.

## Arm A — Kubernetes RR

```text
Same model
Same model-server pods
Same replicas
Same TP
Same hardware
Same workload
No EPP scheduling policy
Stock service-level balancing
```

Purpose:

> What happens when routing has no LLM-specific knowledge?

## Arm B — Load-only

Conceptual routing policy:

```text
inflight-load-producer
       ↓
token-load-scorer
       ↓
least token-loaded suitable endpoint
```

Purpose:

> How much value comes from balancing token work even without prefix stickiness?

## Arm C — Affinity policy only

Conceptual policy:

```text
approx-prefix-cache-producer
       +
load information required by the affinity filter's saturation gate
       ↓
prefix-cache-affinity-filter
       ↓
endpoint selection without the additional token-load ranking stage
```

Important interpretation:

This is not a mathematically “load-blind” arm because the affinity filter itself includes a load-aware saturation gate. Label it **Affinity Policy Only**, not “Cache Only.”

Purpose:

> What does sticky prefix routing provide before the final token-load ranking step?

## Arm D — Full Optimized Baseline

```text
approx-prefix-cache-producer
+ inflight-load-producer
        ↓
prefix-cache-affinity-filter
        ↓
token-load-scorer
```

Purpose:

> What is the production value of the complete recommended policy?

## Recommended interpretation matrix

| Comparison | Meaning |
|---|---|
| D vs A | Total llm-d optimized-routing value |
| D vs B | Incremental value of prefix affinity on top of load-aware routing |
| D vs C | Incremental value of token-load ranking after affinity filtering |
| B vs A | Value of token-load-aware balancing alone |
| C vs A | Value of the affinity policy relative to blind routing |

Do not force all four arms for a fast smoke run.

Use all four for `Full Evaluation` and `Policy Ablation` presets.

---

# 6. Add a negative-control workload

A shared-prefix workload is intentionally favorable to prefix-aware routing.

Therefore a complete report should also include a low-reuse or no-shared-prefix control.

```text
Shared-prefix workload
        ↓
Expected: large locality benefit

Random / low-reuse workload
        ↓
Expected: much smaller affinity benefit
        ↓
Load balancing should still remain useful
```

This prevents an incorrect product conclusion such as:

> “Optimized Baseline always doubles throughput.”

The correct conclusion is workload-dependent:

> Optimized Baseline is especially valuable when repeated prefixes create reusable prefill work and the fleet is approaching saturation, while its load-awareness should keep it robust when locality is weak.

---

# 7. Keep the existing Evaluate landing page

The landing page remains a task/history surface.

```text
Evaluate
 ├─ Optimized Baseline Task A
 ├─ Optimized Baseline Task B
 ├─ Other Evaluate Task ...
 └─ [New Task]
```

Do not turn the landing page into a large configuration form.

## Recommended task-card fields

| Field | Example | Purpose |
|---|---|---|
| Task name | `H100 Qwen3-32B Optimized Routing` | Human identifier |
| Status | `Ready / Benchmarking / Completed / Failed` | Lifecycle |
| Guide | `Optimized Baseline` | Experiment identity |
| Model | `Qwen/Qwen3-32B` | Context |
| Runtime | `vLLM` | Context |
| Accelerator | `16× H100` | Context |
| Pool | `8 replicas · TP2` | Model-server shape |
| Routing | `Affinity + Token Load` | Candidate policy |
| Benchmark | `Full Routing Evaluation` | Workload plan |
| Headline result | `Stable QPS +X% · TTFT P90 -Y%` | Completed tasks only |
| Created / Updated | timestamp | History |

## Card actions

- Open
- Clone
- Rerun Benchmark
- Generate / View Report
- Delete

Do not show low-level Kubernetes fields on the landing card.

---

# 8. New Task should use a full-page wizard

Recommended route:

```text
/evaluate/new?template=optimized-baseline
```

Recommended steps:

```text
1. Goal & Recommendation
        ↓
2. Candidate Configuration
        ↓
3. Benchmark Plan
        ↓
4. Review & Create
```

Keep a sticky **Experiment Summary** on the right.

Deployment happens after task creation on the task detail page.

---

# 9. Recommendation engine

The recommendation engine must be deterministic and explainable.

## Inputs from Cluster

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
cluster.gatewayProviders[]
cluster.monitoringAvailable
cluster.labels
cluster.topology
```

## Inputs from guide metadata

```text
supported accelerator paths
supported model-server paths
default model
reference replicas
reference TP
per-replica device requirements
reference peakPrefillThroughput
known calibration matrix
provider overlays
```

## Recommendation logic

```text
Cluster snapshot
     +
Guide compatibility matrix
     +
Requested evaluation goal
     +
Available accelerator count
     +
Known calibration data
           ↓
Recommended serving profile
           +
Recommended routing config
           +
Benchmark preset
           +
Warnings / alternatives
```

## Recommendation output example

```yaml
recommendation:
  guide: optimized-baseline
  confidence: guide-tested
  serving:
    model: Qwen/Qwen3-32B
    modelServer: vllm
    replicas: 8
    tensorParallel: 2
    acceleratorsPerReplica: 2
    totalAccelerators: 16
  routing:
    policy: optimized-baseline
    prefixProducer: approx-prefix-cache-producer
    affinityFilter: prefix-cache-affinity-filter
    loadProducer: inflight-load-producer
    loadScorer: token-load-scorer
    peakPrefillThroughput: 15928
    calibrationSource: guide-reference
  benchmark:
    preset: full-routing-evaluation
  reasons:
    - Matches the guide reference profile
    - Required accelerator count is available
    - Reference calibration matches model/runtime/TP
```

---

# 10. Step 1 — Goal & Recommendation

## Read-only cluster summary

```text
Current Cluster
NVIDIA H100 × 16
Kubernetes Ready
Gateway available
Prometheus available

[View Cluster]
```

## User inputs

| Field | Control | Required | Default |
|---|---|---:|---|
| Task name | text | yes | generated |
| Evaluation template | cards | yes | Optimized Baseline |
| Goal | cards | yes | Full Evaluation |

## Goal presets

### Full Evaluation — recommended

Runs:

1. deployment validation,
2. routing-policy validation,
3. shared-prefix guide reproduction,
4. RR/load/affinity/full ablation,
5. saturation sweep,
6. negative control,
7. report generation.

### Guide Reproduction

Uses the current guide topology and `guide_optimized-baseline_1.yaml` workload.

### Routing Ablation

Focuses on the four routing arms.

### Capacity / SLO

Focuses on request-rate sweep and maximum stable rate.

### Custom

Unlocks advanced workload and policy fields.

---

# 11. Step 2 — Serving Configuration

The serving section should be compact.

## User-facing fields

| Field | UI | Default source | Notes |
|---|---|---|---|
| Model | searchable select | recommendation | Qwen3-32B reference |
| Model server | segmented/select | recommendation | vLLM / SGLang / supported alternatives |
| Accelerator backend | select | cluster + guide | filter unsupported combinations |
| Replicas | integer | recommendation | 8 on reference GPU path |
| Tensor Parallel | integer | recommendation | TP2 on reference GPU path |
| Image | default/custom | guide | Advanced |
| Extra server args | editor | empty | Advanced |

## Derived values

```text
acceleratorsPerReplica = TP for the default homogeneous GPU path
requiredAccelerators = replicas × acceleratorsPerReplica
```

Do not assume this formula for every accelerator backend without consulting the resolved overlay.

## Validation

```text
required accelerators <= allocatable accelerators
model / runtime path exists
TP is valid for selected model/runtime
selected overlay exists
image is resolvable
server args do not conflict with generated args
```

## Compact UI

```text
Serving
Qwen/Qwen3-32B
vLLM · 8 replicas · TP2
16 × H100

[Edit] [Advanced]
```

---

# 12. Step 2 — Routing Configuration

For normal users, the policy should be selected semantically.

```text
Routing Policy
● Optimized Baseline         Recommended
○ Load-aware only            Advanced experiment
○ Affinity policy only       Advanced experiment
○ Kubernetes RR              Baseline only
```

For a standard candidate task, select `Optimized Baseline` and automatically derive baselines/ablation arms from the benchmark preset.

Do not ask the user to manually configure four deployments.

---

# 13. Routing policy mapping

## Full candidate

```yaml
routing:
  prefixMatchProducer: approx-prefix-cache-producer
  loadProducer: inflight-load-producer
  filters:
    - prefix-cache-affinity-filter
  scorers:
    - token-load-scorer
```

## Backend mapping

```text
policy = optimized-baseline
        ↓
router base values
        +
guides/optimized-baseline/router/optimized-baseline.values.yaml
        ↓
EndpointPickerConfig
```

## Plugin identity validation

Backend must inspect the resolved EPP configuration and verify:

```text
✓ approx-prefix-cache-producer
✓ inflight-load-producer
✓ prefix-cache-affinity-filter
✓ token-load-scorer
✓ default scheduling profile references filter + scorer
✓ modelServers selector matches deployed guide pods
```

---

# 14. Approximate prefix-cache producer

This producer supplies **estimated** prefix-match information to the routing policy.

Conceptually:

```text
Observed requests handled by each endpoint
        ↓
Tokenized / block-oriented prefix representation
        ↓
Per-endpoint approximate cache/LRU state
        ↓
For the next request:
Estimate how much of its prefix is likely resident per endpoint
```

The UI should describe it as:

> Request-history-based prefix cache estimation.

Do not describe it as an exact engine cache inventory.

## Relevant advanced parameters

The concrete parameter surface can evolve with router versions. Product schema should store resolved parameters rather than hard-coding only one router release.

Typical advanced fields to persist when present include:

```text
maxPrefixTokensToMatch
LRU / capacity-related producer settings
token/block processing settings
producer name
```

Normal users should not need to edit these for the reference profile.

---

# 15. Prefix-cache affinity filter

The filter is the main locality decision stage.

Conceptual backend logic:

```text
All healthy candidate endpoints
        ↓
Read estimated prefix-match fraction
        ↓
Identify sticky / high-locality endpoints
        ↓
Estimate load penalty / TTFT cost
        ↓
If sticky endpoints are still acceptable:
    keep locality-favored candidates
Else:
    relax stickiness and preserve capacity
```

The most important product message is:

> Optimized Baseline does not blindly maximize cache hit rate. It preserves locality **until locality becomes too expensive under load**.

---

# 16. `peakPrefillThroughput` calibration

This parameter must have first-class treatment because a wrong value can make the saturation gate behave incorrectly.

## User-facing behavior

Reference-profile UI:

```text
Prefill calibration
✓ 15,928 tok/s
Source: guide reference
Qwen3-32B · H100 · vLLM · TP2
```

Changed model/hardware/runtime:

```text
Prefill calibration
⚠ Reference value no longer matches this deployment

[Auto Calibrate]
[Use known matrix value]
[Enter manually]
```

## Auto Calibrate backend flow

```text
Deploy serving fleet
        ↓
Send warmup cache-miss requests
        ↓
Send measurement cache-miss requests of CHUNK_SIZE
        ↓
Collect TTFT samples
        ↓
median TTFT
        ↓
CHUNK_SIZE / median TTFT
        ↓
peakPrefillThroughput
        ↓
Patch / render candidate router config
        ↓
Restart EPP if required
        ↓
Persist calibration artifact
```

## Required calibration metadata

```text
model
accelerator
runtime
runtime version
TP
chunk size
warmup count
measurement count
median TTFT
calculated throughput
calibration timestamp
source = measured / matrix / guide-default / manual
```

---

# 17. Token-load scorer

The token-load scorer should be explained in terms of work, not simple request counts.

```text
Endpoint A
2 long requests

Endpoint B
5 short requests

Request count alone can misrepresent actual work.
```

The scorer consumes in-flight token information and ranks endpoints according to estimated token work.

Product message:

> Balance the amount of active token work, not merely the number of HTTP requests.

This is particularly important for variable input lengths.

---

# 18. Routing topology

User-facing input:

```text
Routing Mode
● Standalone
○ Gateway
```

If Gateway:

```text
Gateway Provider
GKE / AgentGateway / Istio
```

Backend derives:

```text
ROUTER_STANDALONE_CHART
ROUTER_GATEWAY_CHART
PROVIDER_NAME
GATEWAY_CLASS
ENDPOINT_URL
HTTPRoute details
```

Do not make users re-enter endpoint URL after deployment.

---

# 19. Observability

For Evaluate, observability should be part of the template.

```text
Evidence Collection
✓ Benchmark request metrics
✓ Router/EPP metrics
✓ Model-server metrics
✓ Prefix-cache metrics
✓ Per-pod load metrics
✓ Accelerator metrics when available
```

If Prometheus is unavailable, allow a degraded benchmark but mark the report:

```text
Performance result available
Causal routing evidence incomplete
```

Do not silently present a full-confidence mechanism conclusion without routing/cache/load evidence.

---

# 20. Automatic experiment-arm derivation

The user should configure the production candidate once.

Backend derives benchmark treatments from that candidate.

```text
Candidate
Qwen3-32B
vLLM
8 replicas
TP2
16 H100
Full Optimized Baseline routing

Backend derives:
A RR
B Load-only
C Affinity policy only
D Full Optimized Baseline
```

Lock across arms:

- model,
- model-server image/version,
- replicas,
- TP,
- accelerator placement where feasible,
- request workload,
- load stages,
- prompt/output lengths,
- warmup,
- random seed,
- benchmark duration,
- model-server runtime flags.

Only routing policy should intentionally differ.

---

# 21. Arm-diff UI

Do not show four huge manifests.

Show a policy diff matrix:

| Component | RR | Load-only | Affinity-only | Full |
|---|---:|---:|---:|---:|
| EPP routing | no | yes | yes | yes |
| Approx prefix producer | no | no | yes | yes |
| Affinity filter | no | no | yes | yes |
| In-flight load producer | no | yes | yes* | yes |
| Token-load scorer | no | yes | no | yes |
| Model fleet | same | same | same | same |

`*` Affinity filter may require load information for its saturation-aware gate.

---

# 22. Step 3 — Benchmark Plan

Recommended preset:

```text
Full Optimized Baseline Evaluation
```

Backend orchestrates:

```text
Phase A  Quick Validation
Phase B  Low-load Control
Phase C  Shared-prefix Guide Reproduction
Phase D  Routing Ablation
Phase E  Saturation / Rate Sweep
Phase F  Reuse Geometry Sweep
Phase G  No-reuse Negative Control
Phase H  Calibration Sensitivity (optional)
```

---

# 23. Current guide workload preset

The current dedicated workload is:

```text
Load type              Poisson
Warmup                  15 req/s × 50 s
Main rate ladder        3, 10, 15, 20, 22, 25, 30,
                        35, 40, 43, 46, 49, 52, 55, 57, 60 req/s
Request timeout         30 s
Streaming               true
Prefix groups           150
Prompts / group         5
Shared prefix length    6000 tokens
Question length         1200 tokens
Total input             7200 tokens
Output length           1000 tokens
Multi-turn              false
```

This should be exposed as a named preset:

```text
Guide Shared-Prefix Saturation
```

Do not force the user to enter every field manually.

---

# 24. Advanced workload fields

Keep behind **Advanced Workload**.

| Field | Why it matters |
|---|---|
| Prefix groups | Determines number of independent sticky working sets |
| Prompts per group | Controls reuse frequency |
| Shared prefix length | Controls avoidable prefill work |
| Unique question length | Adds non-reusable prefill |
| Output length | Decode pressure |
| Rate stages | Saturation shape |
| Arrival distribution | Traffic burstiness |
| Stage duration | Statistical confidence |
| Warmup | Seats prefix residents / stabilizes state |
| Request timeout | Failure interpretation |
| Streaming | Latency collection behavior |
| Seed | Reproducibility |
| Multi-turn | Session/context behavior |

---

# 25. Reuse geometry sweep

A single shared-prefix workload does not show where the policy is useful.

Recommended matrix:

```text
Shared Prefix Length
512 / 2k / 6k / 12k

Reuse per Prefix
1 / 2 / 5 / 10 requests
```

Derived variable:

```text
Reusable Prefill Opportunity
≈ sharedPrefixTokens × expectedRepeatedUses
```

Result:

```text
            Reuse count
Prefix      1     2     5     10
512        ...   ...   ...    ...
2k         ...   ...   ...    ...
6k         ...   ...   ...    ...
12k        ...   ...   ...    ...
```

Color by:

```text
Optimized-vs-RR TTFT P90 improvement
or
SLO Goodput improvement
```

This becomes one of the guide's signature charts.

---

# 26. Negative-control workload

Recommended control:

```text
Prefix groups ≈ request count
Prompts/group = 1
```

or use a random-prompt profile that creates little meaningful reuse.

Expected interpretation:

```text
Cache-locality benefit → small
Load-aware benefit      → may remain
Full candidate          → should not catastrophically regress
```

The UI should explicitly label this as a **negative control**, not as the primary workload.

---

# 27. Load-skew workload

To demonstrate the token-load scorer, add variable request lengths.

Example:

```text
Class S
input = 1k
output = 256

Class L
input = 8k
output = 1k

Mixed arrivals
```

This creates a scenario where request-count balancing and token-work balancing diverge.

Useful derived metric:

```text
Per-Pod Token Load CV
```

Lower is better when locality constraints are comparable.

---

# 28. Calibration sensitivity experiment

Optional Advanced preset:

```text
0.5× calibrated peakPrefillThroughput
1.0× calibrated peakPrefillThroughput
1.5× calibrated peakPrefillThroughput
```

Purpose:

- show how mistuning changes saturation behavior,
- prove calibration matters on non-reference hardware,
- identify whether locality is released too early or too late.

Do not run this by default because it intentionally introduces misconfiguration.

---

# 29. SLO profile

Expose a simple default plus Custom.

Recommended fields:

```text
minimum success rate
maximum TTFT P90/P99
optional maximum ITL P95/P99
optional maximum E2E P95/P99
```

## Maximum Stable Request Rate

Define as the highest offered-rate stage that:

1. meets minimum success rate,
2. meets configured latency SLOs,
3. does not show sustained queue growth,
4. completes enough requests for a valid sample.

Persist the exact definition in run metadata and report.

---

# 30. SLO Goodput

Throughput alone rewards overloaded systems that may violate latency targets.

Define:

```text
SLO Goodput
= successful requests per second
  whose request-level latency satisfies configured SLOs
```

Where request-level SLO labels are available, also calculate:

```text
SLO Goodput Ratio
= SLO-compliant completed requests
  / total offered requests
```

Use SLO Goodput as a Tier-1 KPI for production-oriented reports.

---

# 31. Step 4 — Review & Create

## Experiment summary

```text
Environment
16 × NVIDIA H100

Serving
Qwen/Qwen3-32B · vLLM · 8 replicas · TP2

Candidate Routing
Approx Prefix Affinity + Token Load

Calibration
15,928 tok/s · guide reference

Benchmark
Full Optimized Baseline Evaluation
RR / Load / Affinity / Full
Shared-prefix + Negative Control
```

## Quality preview

```text
✓ Guide-compatible model/runtime profile
✓ 16 accelerators available
✓ 8×TP2 resource plan valid
✓ Router policy resolvable
✓ Calibration matches reference profile
✓ Monitoring available
✓ Controlled routing-only comparison
✓ Shared-prefix workload has meaningful reuse
```

Possible warning:

```text
△ Model/runtime/TP differs from the reference calibration.
Run Auto Calibrate before the full benchmark.
```

Actions:

```text
[Back]
[Save Draft]
[Create & Deploy]
```

---

# 32. Task lifecycle

```text
Draft
Prechecking
Deploying
Calibrating
Validating
Ready
Benchmarking
Analyzing
Completed
Failed
```

`Calibrating` is optional and appears only when needed.

Recommended task detail tabs:

```text
Overview | Deployment | Benchmark | Results | Report
```

---

# 33. Task Detail — Overview

One-screen answer to:

- What is deployed?
- What routing policy is active?
- What benchmark is planned/running?
- What is the latest headline result?

## Configuration summary

```text
Cluster        H100 × 16
Model          Qwen3-32B
Runtime        vLLM
Pool           8 × TP2
Routing        Affinity + Token Load
Calibration    15,928 tok/s
Benchmark      Full Routing Evaluation
```

## Lifecycle

```text
Config ✓ → Deploy ✓ → Calibrate ✓ → Validate ✓ → Benchmark ● → Analyze ○ → Report ○
```

## Completed headline KPIs

Show only after validity gates pass:

- Maximum Stable Request Rate delta,
- SLO Goodput delta,
- TTFT P90/P99 delta,
- Peak output tokens/s delta,
- prefix cache hit-rate delta,
- token-load imbalance delta,
- success-rate delta.

---

# 34. Deployment precheck

No user input is required at this stage.

Backend checks:

| Category | Check |
|---|---|
| Cluster | Kubernetes API reachable |
| Accelerator | selected vendor/model exists |
| Capacity | enough devices for replicas × TP |
| Namespace | create/reuse allowed |
| CRDs | required inference/Gateway resources present |
| Secret | HF token available when required |
| Model | supported / resolvable |
| Model server | overlay exists |
| Router | chart + guide values resolvable |
| Gateway | selected provider available |
| Monitoring | required metrics path available |
| Calibration | reference still applicable or calibration scheduled |

UI:

```text
Preflight
✓ Cluster reachable
✓ 16 × H100 available
✓ 8 × TP2 valid
✓ Model overlay resolved
✓ Router values resolved
✓ Monitoring available
✓ Calibration matched
7 / 7 passed
```

---

# 35. Deployment backend state machine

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
CALIBRATING         optional
   ↓
VALIDATING
   ↓
READY
```

---

# 36. Deployment backend execution

## Infrastructure

- create/reuse namespace,
- ensure required CRDs,
- bind secrets,
- resolve Gateway mode,
- prepare monitoring resources.

## Router

Standalone:

```text
base router values
+
optimized-baseline router values
↓
EPP + sidecar proxy
```

Gateway:

```text
base router values
+
optimized-baseline router values
+
provider values
↓
EPP + HTTPRoute + Gateway integration
```

## Model server

Resolve:

```text
accelerator
+ model server
+ infra provider
+ model profile
       ↓
Kustomize overlay
```

Reference:

```text
gpu + vllm + base
→ guides/optimized-baseline/modelserver/gpu/vllm/base/
```

---

# 37. Deployment page UI

Do not stream every Kubernetes event by default.

```text
Infrastructure      ✓
Router              ✓
Model Server        ● Loading Qwen3-32B
Monitoring          ○
Calibration         ○
Validation          ○
```

Runtime facts:

```text
Model Pods      8 / 8
Accelerators    16 × H100
Router          Ready
Endpoint        Pending / Ready
Metrics         Pending / Ready
```

Expandable:

- View Logs
- View Kubernetes Resources
- View Resolved Router Config
- View Generated YAML
- Download Resolved Config

---

# 38. Validation Level 1 — infrastructure readiness

Check:

```text
Router pod Ready
All model-server pods Ready
Service Ready
Gateway / HTTPRoute Ready when applicable
Monitoring scrape targets Ready
```

Failure means benchmark is blocked.

---

# 39. Validation Level 2 — endpoint and model

Backend sends a minimal OpenAI-compatible request.

Pass criteria:

```text
HTTP reachable
success response
requested model exists
valid completion returned
TTFT observed
request completed
```

UI:

```text
Inference
✓ Endpoint reachable
✓ Model matched
✓ Completion successful
TTFT  xxx ms
E2E   xxx ms
```

---

# 40. Validation Level 3 — router policy identity

Inspect EPP resolved config.

Required for Full Optimized Baseline:

```text
✓ approx-prefix-cache-producer loaded
✓ inflight-load-producer loaded
✓ prefix-cache-affinity-filter loaded
✓ token-load-scorer loaded
✓ scheduling profile references expected filter/scorer
✓ model-server selector resolves expected endpoints
```

UI:

```text
Routing Policy
✓ Optimized Baseline policy loaded
✓ 8 model-server endpoints discovered
✓ Prefix affinity enabled
✓ Token-load scoring enabled
```

---

# 41. Validation Level 4 — routing functionality

One successful inference does not prove intelligent routing is working.

Backend should send a small structured probe:

```text
2–4 prefix groups
multiple requests per group
low/moderate load
```

Collect:

- destination pod per request,
- prefix cache hit signal where available,
- EPP request count by destination,
- per-pod active request/token load.

Pass criteria should demonstrate that routing decisions are observable, not necessarily that every repeated request lands on exactly one pod.

Recommended evidence:

```text
✓ Requests distributed across pool
✓ Repeated-prefix routing shows locality signal
✓ Load metrics change with traffic
✓ Prefix hit counters available
```

---

# 42. Validation Level 5 — saturation gate readiness

If using a non-reference model/runtime/hardware profile, require valid calibration.

```text
Reference profile
→ guide calibration accepted

Changed profile
→ measured or approved matrix calibration required
```

UI:

```text
Saturation Gate
✓ peakPrefillThroughput = 15,928 tok/s
Source: measured / guide / matrix
```

---

# 43. Validation Level 6 — observability completeness

Minimum evidence matrix:

| Evidence | Required for full report |
|---|---:|
| Benchmark request lifecycle | yes |
| EPP request routing | yes |
| Model-server running/waiting requests | yes |
| Prefix cache hit/query | strongly recommended |
| KV utilization | recommended |
| Routing plugin latency | recommended |
| Accelerator utilization | recommended |

If required evidence is missing, mark:

```text
Benchmark Ready — Performance Only
```

instead of:

```text
Benchmark Ready — Full Causal Evaluation
```

---

# 44. Benchmark eligibility matrix

```text
Infrastructure      ✓
Endpoint            ✓
Model               ✓
Router Policy       ✓
Endpoint Discovery  ✓
Calibration         ✓
Benchmark Harness   ✓
Metrics             ✓

Benchmark Ready
```

---

# 45. Benchmark execution architecture

A benchmark starts from:

```text
benchmarkRun.deploymentId
benchmarkRun.planId
```

Backend resolves:

```text
namespace
endpoint URL
gateway class
model
model-server runtime
experiment arms
router treatment configs
workload profile
harness
metrics sources
```

Pipeline:

```text
Resolve deployment
      ↓
Snapshot environment
      ↓
Render treatment A
      ↓
Prepare equivalent cache/warmup state
      ↓
Run workload
      ↓
Collect request + router + server metrics
      ↓
Reset / normalize treatment state
      ↓
Repeat for B / C / D
      ↓
Normalize results
      ↓
Validity checks
      ↓
Derived metrics
      ↓
Diagnosis
      ↓
Report model
```

---

# 46. Cache-state fairness between treatments

Because the benchmark uses prefix reuse, warm-state methodology matters.

Persist:

```text
cache reset policy
warmup profile
warmup duration
warmup request count
whether warmup is included in statistics
order of treatments
randomization / repeat order
```

Preferred policy:

```text
Each arm starts from equivalent cold state
→ perform same warmup
→ measure same ladder
```

If cache reset cannot be guaranteed, report that limitation explicitly.

---

# 47. Benchmark live UI

Keep the live view compact.

Header:

```text
Treatment          Full Optimized Baseline
Current rate       35 req/s
Requests           1,482 / 2,100
Success rate       100%
TTFT P90           182 ms
Output tok/s       12.3k
```

Recommended four live charts:

1. achieved request throughput over time,
2. TTFT P90 over time,
3. per-pod running/waiting requests,
4. prefix cache hit rate over time.

Do not show all diagnostic charts during execution.

---

# 48. Benchmark validity gates

## Experiment parity

Verify:

- same model,
- same model-server version/image,
- same replicas,
- same TP,
- same accelerators,
- same server args,
- same workload,
- same rate stages,
- same warmup,
- same cache-state policy,
- no unexpected pod restart.

## Routing treatment validity

Verify each arm actually uses the intended policy.

## Measurement validity

Verify:

- enough completed requests,
- no unexplained harness failures,
- metrics windows align with stages,
- endpoint health is comparable,
- request timeouts are counted consistently.

## Workload validity

For shared-prefix conclusions, verify:

```text
prefix reuse opportunity > 0
```

For negative-control conclusions, verify:

```text
prefix reuse opportunity intentionally low
```

---

# 49. Results page information architecture

Recommended tabs/sections inside Results:

```text
Executive Result
Policy Ablation
Latency & Capacity
Cache Locality
Load Balance
Saturation Behavior
Per-Pod Diagnostics
Resources
Validity
```

Do not start with raw Prometheus charts.

---

# 50. Results — Executive Result

First screen should answer:

> Did Full Optimized Baseline outperform blind routing, and why?

Recommended KPI row:

```text
Max Stable QPS
SLO Goodput
TTFT P90/P99
Peak Output tok/s
Prefix Cache Hit Rate
Load Imbalance
```

Example layout:

```text
Optimized Baseline                                      VALID

                    RR         Load       Affinity       Full
Stable QPS          ...        ...          ...          ...
TTFT P90            ...        ...          ...          ...
Output tok/s        ...        ...          ...          ...
Cache hit           ...        ...          ...          ...
Load CV             ...        ...          ...          ...

Total Routing Value          Full vs RR
Affinity Increment           Full vs Load
Load-Ranking Increment       Full vs Affinity
```

---

# 51. Primary KPI hierarchy

## Tier 1 — decision KPIs

- Maximum Stable Request Rate
- SLO Goodput
- TTFT P90 / P99
- peak sustained output tokens/s
- success rate / timeout rate

## Tier 2 — causal routing evidence

- prefix cache hit rate
- estimated prefix-match / sticky routing signal when exposed
- per-pod token load distribution
- per-pod queue depth
- saturation override / affinity relaxation evidence when exposed
- route distribution by prefix group

## Tier 3 — supporting metrics

- TTFT P50
- ITL P50/P95/P99
- E2E P50/P95/P99
- requests/s
- input tokens/s
- GPU utilization
- KV cache utilization
- EPP plugin latency

---

# 52. Results — Policy Ablation

This is one of the most important sections.

Show a table:

| KPI | RR | Load-only | Affinity-only | Full | Best |
|---|---:|---:|---:|---:|---|
| Stable QPS | | | | | |
| TTFT P90 | | | | | |
| Output tok/s | | | | | |
| Cache hit | | | | | |
| Load CV | | | | | |
| Success | | | | | |

Derived comparisons:

```text
Total Routing Benefit
= Full - RR

Affinity Increment
= Full - Load-only

Token-Load Ranking Increment
= Full - Affinity-only
```

Use percentage delta for scale-friendly comparison, but retain absolute values.

---

# 53. Results — Throughput vs offered load

Primary chart:

```text
X = offered request rate
Y = achieved output tokens/s
Lines = RR / Load / Affinity / Full
```

This reveals the saturation boundary.

Look for:

```text
RR plateaus early
Full continues scaling
```

Do not report only “peak throughput”; show the whole curve.

---

# 54. Results — TTFT tail vs offered load

Chart:

```text
X = offered rate
Y = TTFT P90 or P99
Lines = treatments
```

This is usually the most visually dramatic optimized-baseline result under shared-prefix saturation.

The UI should annotate the first rate where each treatment violates TTFT SLO.

---

# 55. Results — ITL trade-off

Affinity can pack more work onto cache-warm endpoints.

Therefore do not hide ITL.

Show:

```text
TTFT improvement
vs
ITL change
```

A valid conclusion may be:

```text
First-token latency and throughput improve dramatically,
while per-token decode latency changes only slightly.
```

Or, for some engine/workload:

```text
TTFT improves strongly,
ITL regresses moderately due to higher useful concurrency on warm endpoints.
```

The report must preserve this trade-off.

---

# 56. Results — Prefix cache hit rate

For vLLM, collect available prefix cache query/hit counters.

Derived:

```text
Prefix Cache Hit Rate
= prefix_cache_hits_total / prefix_cache_queries_total
```

Show:

```text
RR
Load-only
Affinity-only
Full
```

Expected pattern under the guide shared-prefix workload:

```text
Affinity-enabled arms > non-affinity arms
```

But never assume this; report observed values.

---

# 57. Results — Prefix group stickiness

If request-level destination is available, calculate:

```text
Prefix Group Stickiness
= requests for a prefix group sent to its dominant endpoint
  / total requests for that prefix group
```

Aggregate:

```text
median stickiness
P10/P90 stickiness
distribution across groups
```

This is highly intuitive evidence of affinity behavior.

---

# 58. Results — Prefix Group × Pod heatmap

Recommended signature chart:

```text
Rows    = prefix groups
Columns = model-server pods
Cell    = request count or hit-weighted request count
```

Interpretation:

RR:

```text
Requests from each group spread across many pods
```

Full:

```text
Each group shows concentrated routing,
except when load pressure forces spillover
```

This chart should appear in the full report, not necessarily on the landing page.

---

# 59. Results — Per-pod token load

Show:

- mean in-flight tokens,
- P95 in-flight tokens,
- running requests,
- waiting requests,
- achieved requests/s,
- output tokens/s,
- cache hit rate,
- KV usage.

Recommended visualization:

```text
Pod 1  █████████
a
Pod 2  ████████
Pod 3  ██████████
...
```

Use the same time window and scale across treatments.

---

# 60. Derived Load Balance CV

For a selected per-pod load signal `L_i`:

```text
Load Balance CV
= standard_deviation(L_i) / mean(L_i)
```

Lower generally means more balanced.

But do not optimize this metric in isolation.

A perfectly balanced request distribution may destroy useful prefix locality.

Therefore display:

```text
Load Balance CV
        alongside
Prefix Cache Hit Rate
```

---

# 61. Locality–Balance Pareto chart

Signature chart:

```text
X = load imbalance (CV or similar)
Y = prefix cache hit rate / stickiness
Point = treatment or rate stage
```

Desired region:

```text
high locality
+
acceptable balance
```

This chart visually explains the entire guide better than a single throughput number.

---

# 62. Saturation-aware override evidence

When the router exposes enough evidence, calculate how often affinity was relaxed because locality would create too much load penalty.

Potential metrics:

```text
candidate count before filter
candidate count after filter
sticky candidates retained
non-sticky fallback decisions
estimated TTFT difference
filter/plugin reason counters
```

If the router does not expose a direct override counter, derive cautiously from request traces and label the metric **estimated**.

Do not fabricate an exact override count.

---

# 63. Derived Locality Efficiency

Optional derived metric:

```text
Locality Efficiency
= prefix cache hit rate
  / normalized load imbalance penalty
```

Do not use this as a universal benchmark standard.

It is a dashboard convenience metric and must always be accompanied by the raw inputs.

---

# 64. Derived Prefill Recompute Proxy

When request-level cached-token information exists:

```text
Recomputed Prefill Tokens
= input tokens - cached/reused input tokens
```

Aggregate:

```text
recomputed prefill tokens / request
recomputed prefill tokens / second
fraction of input prefilling avoided
```

This connects routing decisions directly to saved work.

If only aggregate cache-hit counters are available, label the result as a proxy rather than exact per-request avoided compute.

---

# 65. Results — Queue behavior

Show:

```text
waiting requests vs offered load
```

Important diagnosis:

```text
RR
blindly spreads shared prefixes
→ repeated prefill
→ useful capacity consumed
→ queue grows earlier

Full
prefix reuse preserved
→ less repeated prefill
→ queue growth delayed
```

This provides the bridge between cache locality and TTFT tail.

---

# 66. Results — Failure / timeout behavior

Always show:

- total requests,
- completed,
- failed,
- timed out,
- HTTP error breakdown.

Do not silently exclude failed requests from latency summaries.

A treatment with lower latency only because many requests timed out is invalid.

---

# 67. Results — Router overhead

Intelligent routing adds EPP work.

Collect:

```text
EPP plugin duration
routing decision latency
proxy overhead where measurable
```

Report P50/P95/P99.

The value story should demonstrate that routing overhead is small relative to saved model prefill/queue time.

---

# 68. Results — Accelerator utilization

Collect when available:

- GPU/XPU utilization,
- memory usage,
- memory bandwidth proxies,
- power if available,
- per-pod utilization imbalance.

Interpret carefully.

Higher utilization can mean either:

```text
better useful work
or
overload
```

Always pair accelerator utilization with throughput and latency.

---

# 69. Results — Resource efficiency

Derived metrics:

```text
Output tokens / accelerator-second
SLO-compliant requests / accelerator-second
SLO Goodput / accelerator
```

Because all main arms should use the same hardware footprint, improvements are directly interpretable as serving-efficiency gains.

---

# 70. Results — Negative Control

First screen for the control:

```text
Low-Reuse Workload

RR                 ...
Load-only          ...
Affinity-only      ...
Full               ...
```

Interpretation categories:

```text
PASS
Full remains competitive and load-aware behavior dominates.

WARNING
Affinity causes meaningful regression with little reuse.

INVALID
Workload unexpectedly had high prefix reuse.
```

This prevents overgeneralization.

---

# 71. Results — Reuse Geometry Heatmap

```text
X = reuse count
Y = shared prefix length
Color = Full vs RR SLO Goodput gain
```

This answers:

> At what workload geometry does Optimized Baseline become materially useful?

Suggested annotation:

```text
Low-value region
Moderate-value region
High-value region
```

Do not define fixed universal thresholds without data.

---

# 72. Results — Calibration Sensitivity

Chart:

```text
X = peakPrefillThroughput multiplier
Y = TTFT P90 / cache hit / load CV
```

Show only for custom/advanced benchmark runs.

Diagnosis:

```text
Too low
→ affinity may be abandoned too early
→ locality drops

Too high
→ affinity may be retained too long
→ hot sticky endpoint / queue pressure
```

---

# 73. Per-pod diagnostic table

| Pod | Requests | Input tok/s | Output tok/s | Running | Waiting | Cache hit | KV usage | Accelerator util |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| pod-0 | | | | | | | | |
| pod-1 | | | | | | | | |

Allow sorting by:

- waiting requests,
- token load,
- cache hit,
- throughput.

Use this only in diagnostic detail.

---

# 74. Diagnosis engine

The UI can generate evidence-based diagnoses.

## Low cache locality

Evidence:

```text
cache hit low
stickiness low
loads not saturated
```

Possible conclusion:

> The workload may not contain enough repeated prefixes, or affinity routing is not taking effect.

## Sticky endpoint overload

Evidence:

```text
cache hit high
one/few pods have high waiting requests
other pods materially colder
TTFT tail rises
```

Possible conclusion:

> Locality is being retained too aggressively; verify prefill calibration and saturation behavior.

## Poor token-load balance

Evidence:

```text
token-load CV high
request count may look balanced
variable request lengths present
```

Possible conclusion:

> Request distribution appears count-balanced but token work is skewed; inspect token-load producer/scorer evidence.

## Router-bound

Evidence:

```text
model-server queues healthy
cache healthy
EPP/plugin latency high
```

Possible conclusion:

> Scheduling overhead is contributing materially to request latency.

## Model-server-bound

Evidence:

```text
all pods similarly saturated
queues grow fleet-wide
cache hit remains healthy
router latency healthy
```

Possible conclusion:

> The fleet has reached model-serving capacity; routing is no longer the dominant bottleneck.

---

# 75. Current upstream benchmark — reference interpretation

Reference Qwen3-32B / vLLM benchmark uses:

```text
16 × H100
8 model-server pods
TP2
same fleet for both treatments
shared-prefix workload
Poisson rate ladder 3 → 60
```

Published summary shows approximately:

```text
Peak output tok/s
RR      7,049
Full   14,941
Delta  +111.9%

At rate 60
TTFT P90
RR      154.1 s
Full      0.9 s

ITL P50
RR      37.8 ms
Full    37.5 ms
```

The correct UI interpretation is not merely:

```text
Router is 2× faster
```

It is:

```text
Under a high-reuse shared-prefix workload,
blind routing repeats expensive prefills across the fleet and reaches saturation earlier.
The optimized policy preserves prefix locality while using load information to avoid pathological stickiness,
which delays queue growth and preserves first-token latency at much higher load.
```

---

# 76. Do not use one benchmark result as a universal multiplier

The upstream gpt-oss-120B report shows a smaller throughput delta but still a substantial latency-tail improvement.

Therefore the product should never hard-code a headline such as:

```text
Optimized Baseline = 2× throughput
```

Instead display:

```text
Observed on this run
```

and compare against the task's actual baseline.

---

# 77. Report generation — required sections

Recommended report structure:

```text
1. Executive Summary
2. Test Environment
3. Serving Configuration
4. Routing Policies / Experiment Arms
5. Calibration
6. Benchmark Methodology
7. Deployment & Validation Evidence
8. Performance Overview
9. Policy Ablation
10. Prefix Locality Evidence
11. Load-Balance Evidence
12. Saturation & Queue Analysis
13. Reuse Geometry / Negative Control
14. Resource Efficiency
15. Trade-offs & Limitations
16. Reproducibility Artifacts
```

---

# 78. Report Section 1 — Executive Summary

Headline table:

| KPI | RR | Full | Delta |
|---|---:|---:|---:|
| Maximum Stable QPS | | | |
| SLO Goodput | | | |
| Peak output tok/s | | | |
| TTFT P90 | | | |
| TTFT P99 | | | |
| Prefix cache hit | | | |
| Success rate | | | |

Then show ablation summary:

```text
Total routing value
Affinity increment
Token-load ranking increment
```

Auto-generated conclusion must be evidence-based.

Example:

```text
Under a shared-prefix workload, the full routing policy sustained a higher request rate before TTFT/queue saturation. Prefix-cache hit rate increased while per-pod token-load imbalance remained within the observed healthy range, supporting the conclusion that the gain came from preserved prefix locality without uncontrolled endpoint overload.
```

---

# 79. Report Section 2 — Test Environment

## Cluster snapshot

- cluster identifier/name,
- Kubernetes version,
- provider,
- nodes used,
- accelerator vendor/model/count,
- host CPU/memory relevant to serving,
- Gateway topology.

## Software

- llm-d commit/tag,
- llm-d-router version/chart,
- llm-d-benchmark version/commit,
- model-server engine/version,
- model-server image digest/tag,
- accelerator driver/runtime,
- benchmark harness/version.

---

# 80. Report Section 3 — Serving Configuration

Include:

```text
Model
Model-server engine
Replicas
TP
Accelerators / replica
Total accelerators
Server args
Model max length if changed
Chunk / max batched token settings if relevant
```

Use a single shared serving configuration because it should be identical across routing treatments.

---

# 81. Report Section 4 — Routing Policies

Use a matrix:

| Routing Component | RR | Load | Affinity | Full |
|---|---:|---:|---:|---:|
| EPP | | | | |
| Approx prefix producer | | | | |
| In-flight load producer | | | | |
| Affinity filter | | | | |
| Token-load scorer | | | | |

Also store resolved EndpointPickerConfig hash for every treatment.

---

# 82. Report Section 5 — Calibration

Include:

```text
peakPrefillThroughput
source
model
runtime
accelerator
TP
chunk size
calibration median TTFT
calibration date
```

If the value comes from a matrix/proxy rather than a live measurement, state it explicitly.

---

# 83. Report Section 6 — Benchmark Methodology

## Workload

- workload preset,
- prefix groups,
- prompts/group,
- shared prefix length,
- question length,
- total input length,
- output length,
- streaming,
- multi-turn,
- request timeout.

## Load

- arrival type,
- warmup,
- each rate stage,
- duration per stage,
- repeats,
- seed.

## Treatment state

- treatment order,
- cache reset policy,
- warmup parity,
- restart policy.

## SLO

Include exact stable-rate and SLO-goodput definitions.

---

# 84. Report Section 7 — Deployment & Validation

Short matrix:

| Check | Result |
|---|---|
| Router Ready | ✓ |
| Model Pods Ready | ✓ |
| Endpoint Smoke Test | ✓ |
| Correct Model | ✓ |
| Expected EPP Plugins | ✓ |
| Endpoint Discovery | ✓ |
| Prefix Metrics | ✓ |
| Load Metrics | ✓ |
| Calibration | ✓ |

---

# 85. Report Section 8 — Performance Overview

Required charts:

1. output tokens/s vs offered QPS,
2. TTFT P90 vs offered QPS,
3. SLO Goodput vs offered QPS,
4. success/failure vs offered QPS.

Secondary:

- ITL,
- E2E,
- requests/s.

---

# 86. Report Section 9 — Policy Ablation

Show:

```text
RR → Load → Affinity → Full
```

Do not imply strict monotonic improvement; report observed results.

Explain the incremental contribution using the controlled comparisons.

---

# 87. Report Section 10 — Prefix Locality Evidence

Include:

- prefix cache hit rate,
- prefix group stickiness,
- Prefix Group × Pod heatmap,
- recomputed-prefill proxy when available,
- locality vs offered load.

This section explains **why repeated prefixes become cheaper**.

---

# 88. Report Section 11 — Load Balance Evidence

Include:

- per-pod token load,
- running/waiting requests,
- load CV,
- queue distribution,
- Locality–Balance Pareto.

This section explains **why affinity does not simply turn into hot-spot routing**.

---

# 89. Report Section 12 — Saturation Analysis

Identify:

```text
first TTFT SLO violation
first sustained queue growth
first failure/timeout stage
peak stable throughput
```

for each treatment.

Chart:

```text
Offered QPS → Queue → TTFT → Stable/Unstable
```

---

# 90. Report Section 13 — Workload Sensitivity

Include when Full Evaluation was selected:

- shared-prefix result,
- low-reuse negative control,
- prefix-length/reuse heatmap.

Conclusion should state where the routing policy is most valuable.

---

# 91. Report Section 14 — Resource Efficiency

Include:

```text
output tokens / accelerator-second
SLO requests / accelerator-second
mean accelerator utilization
per-pod utilization spread
```

Because treatment hardware is held constant, this gives a clean productivity view.

---

# 92. Report Section 15 — Trade-offs & Limitations

Potential trade-offs:

- affinity can concentrate work on warm endpoints,
- ITL can move differently from TTFT,
- incorrect prefill calibration can change the locality/load trade-off,
- approximate cache state can diverge from actual residency,
- low-reuse workloads may not gain much from affinity,
- router complexity introduces small scheduling overhead,
- results depend strongly on model, engine, accelerator, TP, and workload geometry.

Do not present these as failures unless evidence says so.

---

# 93. Report Section 16 — Reproducibility Artifacts

Attach or link:

- normalized task JSON/YAML,
- cluster snapshot,
- resolved router config for every arm,
- model-server manifests,
- workload YAML,
- calibration artifact,
- benchmark CLI command,
- raw request results,
- Prometheus snapshots/queries,
- analysis output,
- software versions,
- report generation timestamp.

---

# 94. Suggested normalized task schema

```yaml
apiVersion: evaluate.llm-d.ai/v1alpha1
kind: EvaluationTask
metadata:
  name: h100-qwen32b-optimized-baseline
spec:
  template: optimized-baseline

  clusterRef: cluster-01

  goal:
    preset: full-evaluation

  serving:
    model: Qwen/Qwen3-32B
    modelServer: vllm
    acceleratorBackend: gpu
    infraProvider: base
    replicas: 8
    tensorParallel: 2
    image:
      mode: guide-default
    extraArgs: []

  routing:
    mode: standalone
    policy: optimized-baseline
    calibration:
      peakPrefillThroughput: 15928
      source: guide-reference

  observability:
    benchmarkMetrics: true
    routerMetrics: true
    modelServerMetrics: true
    acceleratorMetrics: true

  benchmark:
    preset: full-optimized-baseline-evaluation
    treatments:
      - kubernetes-rr
      - load-only
      - affinity-only
      - optimized-baseline
    workloads:
      - guide-shared-prefix
      - low-reuse-control
    repeats: 3
    cacheStatePolicy: reset-and-equal-warmup
    slo:
      minSuccessRate: 0.99
      ttftP99Seconds: null
      itlP99Seconds: null
```

---

# 95. Suggested deployment record schema

```yaml
status:
  deployment:
    namespace: llm-d-optimized-baseline
    router:
      release: optimized-baseline
      mode: standalone
      endpointUrl: http://...
      resolvedConfigHash: sha256:...
      plugins:
        - approx-prefix-cache-producer
        - inflight-load-producer
        - prefix-cache-affinity-filter
        - token-load-scorer
    modelServer:
      engine: vllm
      model: Qwen/Qwen3-32B
      replicasReady: 8
      replicasDesired: 8
      tensorParallel: 2
      acceleratorsPerReplica: 2
    calibration:
      peakPrefillThroughput: 15928
      source: guide-reference
      valid: true
```

---

# 96. Suggested normalized run-result schema

```yaml
run:
  id: run-2026-09-06-001
  validity: valid

  treatments:
    rr:
      maxStableQps: null
      peakOutputTokensPerSec: null
      sloGoodput: null
      ttft:
        p50: null
        p90: null
        p99: null
      itl:
        p50: null
        p95: null
        p99: null
      successRate: null
      prefixCacheHitRate: null
      loadCv: null

    loadOnly: {}
    affinityOnly: {}
    optimized: {}

  derived:
    totalRoutingBenefit:
      stableQpsPct: null
      ttftP90Pct: null
      outputThroughputPct: null
    affinityIncrement:
      stableQpsPct: null
      cacheHitPct: null
    loadRankingIncrement:
      stableQpsPct: null
      loadCvPct: null

  evidence:
    prefixGroupStickiness: null
    recomputedPrefillTokensPerRequest: null
    routerDecisionP95Ms: null
    perPod: []
```

---

# 97. Backend treatment model

Treat routing policy as a first-class reusable entity.

```text
Treatment
  ├─ servingConfigHash
  ├─ routerPolicyId
  ├─ routerConfigHash
  ├─ endpoint
  ├─ workloadId
  ├─ warmupPolicy
  ├─ runId
  └─ metricsWindow
```

This makes parity validation straightforward.

---

# 98. Backend metric normalization

Different engines may expose different metric names.

Normalize them into semantic fields:

```text
server.runningRequests
server.waitingRequests
server.kvUsage
server.prefixCacheHits
server.prefixCacheQueries
server.inputTokens
server.outputTokens
router.requestsByEndpoint
router.pluginLatency
accelerator.utilization
```

Then map vLLM/SGLang/runtime-specific metrics to this schema.

The Results UI should consume normalized semantics, not hard-code one engine's Prometheus names everywhere.

---

# 99. vLLM evidence mapping

Examples of useful signals include:

```text
vllm:num_requests_running
vllm:num_requests_waiting
vllm:kv_cache_usage_perc
vllm:prefix_cache_hits_total
vllm:prefix_cache_queries_total
vllm:time_to_first_token_seconds
vllm:inter_token_latency_seconds
```

Exact exported metric names can change by version; resolve against the installed engine and preserve the raw metric mapping in report metadata.

---

# 100. SGLang evidence mapping

Normalize equivalent SGLang signals such as:

```text
running requests
queue requests
token usage
cache hit rate
latency metrics
```

Do not force vLLM metric names onto an SGLang deployment.

Reference SGLang calibration differs from vLLM and must be treated separately.

---

# 101. Intel XPU considerations

For Intel XPU, keep the same product semantics:

```text
single model-server pool
approximate prefix affinity
token-load-aware routing
```

But do not reuse the H100 reference calibration blindly.

The recommendation layer should:

1. resolve the XPU model-server overlay,
2. inspect model/TP/device count,
3. use a measured calibration if available,
4. otherwise label a borrowed/proxy value as such,
5. strongly recommend Auto Calibrate before Full Evaluation.

The benchmark KPIs remain the same.

Do not create XPU-specific result semantics unless the runtime exposes additional useful evidence.

---

# 102. Multi-hardware comparison

When users compare runs across hardware, do not merge them into the same routing-only causal experiment.

Instead present:

```text
Within-run routing benefit
Full vs RR on H100

Within-run routing benefit
Full vs RR on XPU

Then compare the benefit curves
```

This avoids confounding hardware performance with routing performance.

---

# 103. Data that must be visible on the Results page

## Performance

- offered QPS,
- achieved QPS,
- input/output tokens/s,
- TTFT P50/P90/P99,
- ITL P50/P95/P99,
- E2E P50/P95/P99,
- success/failure/timeout,
- Maximum Stable QPS,
- SLO Goodput.

## Locality

- prefix cache hit rate,
- prefix group stickiness,
- route concentration by prefix group,
- cached/recomputed prompt token evidence when available.

## Load

- per-pod token load,
- running requests,
- waiting requests,
- load CV,
- queue-growth behavior.

## Router

- policy identity,
- EPP/plugin latency,
- endpoint request counts,
- candidate/filter evidence when exposed,
- calibration value/source.

## Resources

- accelerator utilization,
- memory/KV usage,
- per-pod resource spread.

---

# 104. Data that should not dominate the first screen

Do not lead with:

- raw Kubernetes pod names,
- container restart logs,
- every Prometheus series,
- Helm values,
- full router YAML,
- raw benchmark JSON,
- image digests,
- node labels.

These belong in expandable evidence / artifacts.

The first screen is for the decision:

> Is the optimized policy materially better and is the mechanism supported by evidence?

---

# 105. Recommended signature charts

If screen space is limited, prioritize these six.

## 1. Throughput vs Offered QPS

Shows the saturation boundary.

## 2. TTFT P90/P99 vs Offered QPS

Shows tail collapse avoidance.

## 3. Prefix Cache Hit Rate vs Load

Shows locality evidence.

## 4. Locality–Balance Pareto

Shows the central trade-off.

## 5. Prefix Group × Pod Heatmap

Shows routing stickiness spatially.

## 6. Reuse Geometry Benefit Heatmap

Shows when the policy is worth using.

---

# 106. Recommended Results first screen

```text
Optimized Baseline                                     VALID
Qwen3-32B · vLLM · 8×TP2 · 16 H100

                     RR       Load     Affinity      Full
Stable QPS          20.0      30.0       45.0       55.0
SLO Goodput         ...       ...        ...        ...
TTFT P90            ...       ...        ...        ...
Output tok/s        ...       ...        ...        ...
Cache Hit           ...       ...        ...        ...
Load CV             ...       ...        ...        ...

Full vs RR
Stable Rate        +...
TTFT P90           -...
Output Throughput  +...

WHY
Prefix locality ↑
       +
Token-load imbalance controlled
       ↓
Repeated prefill ↓
Queue growth delayed
       ↓
TTFT tail protected at higher load
```

Numbers above are illustrative except where a concrete run populates them.

---

# 107. How to demonstrate the maximum value of Optimized Baseline

The benchmark should prove five layers.

## Layer 1 — policy is really active

```text
Expected EPP plugins loaded
Expected endpoints discovered
```

## Layer 2 — routing decisions change

```text
Repeated-prefix requests become more concentrated on useful endpoints
Token-load scorer changes endpoint ranking under skew
```

## Layer 3 — useful model work changes

```text
Prefix hit ↑
Recomputed prefill ↓
Queue growth delayed
```

## Layer 4 — user-facing SLO changes

```text
TTFT tail ↓
Stable QPS ↑
SLO Goodput ↑
```

## Layer 5 — workload boundary is understood

```text
High-reuse workload → strong benefit
Low-reuse control   → smaller affinity benefit
```

Only when all five are shown does the report fully explain the value of the guide.

---

# 108. The most important single story for the UI

Bad story:

```text
Optimized Baseline
Throughput +112%
```

Better story:

```text
Repeated 6k-token prefixes
        ↓
RR spreads them across the fleet
        ↓
Each endpoint repeats prefill
        ↓
Useful capacity is consumed
        ↓
Queue and TTFT tail grow early

Optimized Baseline
        ↓
Approximate prefix affinity preserves reuse
        +
Token-load awareness prevents pathological hot spots
        ↓
Repeated prefill falls
        ↓
Fleet reaches saturation later
        ↓
Higher stable throughput + lower TTFT tail
```

That is the product narrative the Results page and Report should tell.

---

# 109. Optimized Baseline benchmark decision matrix

| Question | Required experiment | Primary evidence |
|---|---|---|
| Is llm-d routing better than RR? | RR vs Full | Stable QPS, TTFT, throughput |
| Does prefix affinity matter? | Load-only vs Full | cache hit, stickiness, TTFT |
| Does token-load ranking matter? | Affinity-only vs Full | token-load CV, queue, stable QPS |
| Does it help at saturation? | Rate sweep | queue, TTFT, failures |
| Does it help without reuse? | Negative control | Full vs RR under low reuse |
| Is calibration correct? | calibration + optional sensitivity | locality/load trade-off |
| Where is it most valuable? | reuse geometry sweep | SLO Goodput heatmap |

---

# 110. Configuration-to-report traceability

Every reported KPI should be traceable back to:

```text
Task
  ↓
Serving Config Hash
  ↓
Router Treatment Config Hash
  ↓
Calibration Record
  ↓
Workload Hash
  ↓
Benchmark Run
  ↓
Metrics Window
  ↓
Derived KPI
```

This is necessary for reproducible comparisons.

---

# 111. Recommended backend entities

```text
EvaluationTask
Deployment
ServingConfiguration
RoutingPolicy
RoutingTreatment
CalibrationRecord
BenchmarkPlan
BenchmarkRun
MetricsSnapshot
AnalysisResult
Report
Artifact
```

Keep these semantic rather than storing one giant unstructured task blob.

---

# 112. Recommended actions by task state

## Draft

```text
Edit
Clone
Delete
Create & Deploy
```

## Deploying

```text
View Progress
View Logs
Cancel if supported
```

## Ready

```text
Run Benchmark
Edit Benchmark Plan
Validate Again
```

## Completed

```text
View Results
Generate / View Report
Rerun
Clone
Download Artifacts
```

## Failed

```text
View Failure
Retry failed stage
Edit configuration if root cause is config
```

---

# 113. Do not ask users for backend-derived fields repeatedly

Once a Deployment exists, Benchmark should resolve:

```text
namespace
endpoint URL
gateway class
model
runtime
router policy
replicas
TP
accelerator count
```

from the deployment record.

Do not ask the user to re-enter them in the Benchmark tab.

---

# 114. Guide Reproduction vs Production Evaluation

## Guide Reproduction

Goal:

```text
Can I reproduce the upstream-shaped shared-prefix result on this cluster?
```

Use:

- reference or resolved topology,
- dedicated guide workload,
- RR vs Full,
- optional ablation.

## Production Evaluation

Goal:

```text
Should I use this routing policy for my workload?
```

Add:

- actual ISL/OSL distribution,
- actual reuse distribution,
- actual arrival shape,
- SLO profile,
- low-reuse control,
- capacity sweep,
- repeated runs.

The UI should label these purposes clearly.

---

# 115. Recommended default presets

```text
Quick Validation
  1 treatment
  short workload
  confirms path only

Guide Reproduction
  RR + Full
  guide shared-prefix workload

Full Evaluation
  RR + Load + Affinity + Full
  guide shared-prefix
  saturation sweep
  negative control
  reuse geometry subset

Policy Ablation
  all routing arms
  focused metrics

Production Capacity
  RR + Full
  custom workload
  SLO / stable-rate analysis
```

---

# 116. Result confidence levels

## High confidence

```text
controlled parity
all treatments validated
cache/load/router evidence complete
repeats consistent
no restarts
```

## Medium confidence

```text
performance metrics complete
some mechanism metrics missing
```

## Low confidence

```text
parity warning
insufficient requests
missing cache-state fairness
unexpected restart
```

Use a visible badge:

```text
VALID — Full Causal Evidence
VALID — Performance Evidence Only
WARNING — Partial Evidence
INVALID
```

---

# 117. Statistical presentation

For repeated runs, show:

```text
median
min/max or confidence interval
run-to-run CV
```

Do not compare two single noisy peak points when a repeat set exists.

For rate ladders, preserve per-stage samples and aggregate only for the executive summary.

---

# 118. Benchmark duration and cost UX

Before run, estimate:

```text
number of treatments
number of workload phases
number of rate stages
repeats
approximate request count
```

Show:

```text
Experiment size
4 treatments · 2 workloads · 16 rate stages · 3 repeats
```

If cluster cost data is unavailable, do not invent dollar cost.

---

# 119. Failure taxonomy

Normalize failures:

```text
CONFIG_INVALID
RESOURCE_INSUFFICIENT
ROUTER_DEPLOY_FAILED
MODEL_DEPLOY_FAILED
MODEL_LOAD_TIMEOUT
CALIBRATION_FAILED
POLICY_VALIDATION_FAILED
ENDPOINT_UNREACHABLE
BENCHMARK_HARNESS_FAILED
METRICS_INCOMPLETE
WORKLOAD_INVALID
RESULT_PARITY_FAILED
ANALYSIS_FAILED
```

Each failure should map to one actionable UI recommendation.

---

# 120. Final product principle

Optimized Baseline should be presented as the **reference intelligent-routing foundation**.

Its Evaluate experience must not stop at:

```text
“the endpoint works”
```

or:

```text
“throughput is higher”
```

It should prove:

```text
1. The expected routing policy was deployed.
2. Prefix locality actually increased where reuse existed.
3. Token load remained controlled as locality increased.
4. Repeated prefill and/or queue pressure decreased.
5. TTFT tail and stable capacity improved.
6. The gain shrinks appropriately when prefix reuse disappears.
7. The exact configuration and benchmark can be reproduced.
```

The strongest one-line summary is:

> **Optimized Baseline uses approximate prefix locality to avoid unnecessary repeated prefill, but continuously accounts for token load so cache stickiness does not become a hot-spot problem; the benchmark should quantify both sides of that trade-off and then show the resulting gain in SLO-compliant serving capacity.**

---

# Appendix A — Current upstream source paths used by this design

```text
guides/optimized-baseline/README.md
guides/optimized-baseline/guide.yaml
guides/optimized-baseline/router/optimized-baseline.values.yaml
guides/optimized-baseline/modelserver/gpu/vllm/base/patch-vllm.yaml
guides/optimized-baseline/benchmark-results/vllm-qwen3-32b-h100/README.md
guides/optimized-baseline/benchmark-results/sglang-qwen3-32b-h100/README.md
guides/optimized-baseline/benchmark-results/vllm-gpt-oss-120b-h100/README.md
guides/recipes/router/calibration/README.md
guides/recipes/router/calibration/configuration-matrix.md
```

Benchmark workload:

```text
llm-d-benchmark/workload/profiles/inference-perf/guide_optimized-baseline_1.yaml.in
```

---

# Appendix B — Product-level causal metric map

| Causal stage | Raw evidence | Derived evidence | User-facing conclusion |
|---|---|---|---|
| Request has reuse opportunity | workload prefix groups/length | reuse opportunity | This workload can benefit from locality |
| Router estimates locality | approximate prefix producer output / routing trace | stickiness | Router is acting on reusable prefixes |
| Router controls load | in-flight token load, waiting requests | load CV | Locality is not creating uncontrolled imbalance |
| Model repeats less prefill | cache hit/cached-token evidence | recomputed-prefill proxy | Less accelerator work is wasted |
| Queue pressure changes | waiting requests | saturation point | Fleet reaches overload later |
| User SLO changes | TTFT/ITL/E2E | stable QPS, SLO goodput | Routing creates production value |

---

# Appendix C — Minimal first implementation

If implementation bandwidth is limited, ship in this order.

## MVP 1

- task wizard,
- candidate config,
- RR vs Full treatments,
- deployment validation,
- guide workload,
- throughput + TTFT + success,
- report export.

## MVP 2

Add:

- prefix cache hit,
- per-pod running/waiting,
- calibration handling,
- stable QPS,
- SLO Goodput,
- per-rate charts.

## MVP 3

Add:

- four-arm ablation,
- prefix stickiness,
- load CV,
- negative control,
- causal diagnosis.

## MVP 4

Add:

- reuse geometry heatmap,
- calibration sensitivity,
- automated recommendations,
- cross-hardware run comparison.

The MVP sequence should never compromise experiment parity or result validity.
