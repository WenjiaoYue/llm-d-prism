# Evaluate UI Design — Precise Prefix Cache Routing

> Scope: redesign the existing **Evaluate** workflow for the llm-d `precise-prefix-cache-routing` guide, from task creation through deployment, runtime validation, benchmark execution, evidence analysis, and final report generation.
>
> Assumption: **Cluster is configured on a separate Cluster page.** Evaluate reads the selected cluster's runtime/resource metadata but does not ask the user to configure the cluster again.
>
> Current-guide basis: llm-d `main`, reviewed 2026-09-06. The current guide uses `precise-prefix-cache-producer` + `prefix-cache-affinity-filter` + `token-load-scorer`, not the older single `precise-prefix-cache-scorer` flow.

---

# 1. Product goal

The Evaluate experience must answer six questions in order:

1. **What routing behavior am I evaluating?** — naive routing, approximate prefix affinity, or precise event-driven prefix affinity.
2. **Is the precise-routing configuration internally consistent?** — model/tokenizer, block size, KV-event ports/topics, router producer/filter wiring, calibration, runtime topology.
3. **Did precise cache-state tracking actually become healthy?** — every model-server pod publishes events, the EPP subscribes, the index receives admissions/evictions, prompt lookup works, and metrics are available.
4. **Did routing decisions actually exploit cache locality?** — repeated-prefix requests return to cache-warm endpoints when those endpoints are not overloaded.
5. **Did that locality reduce expensive prefill work and improve serving capacity?** — more cached prompt tokens, less recompute, lower TTFT/queue pressure, higher stable throughput.
6. **Can I export a reproducible report that separates the value of the router from the value of precise cache knowledge?**

The UI should tell one causal story:

```text
Model-server KV block allocation / eviction
                ↓
         KV-cache events over ZMQ
                ↓
  precise-prefix-cache-producer builds
       per-pod block-residency index
                ↓
Incoming prompt → exact token IDs → block lookup
                ↓
Cache-warm endpoint set is identified
                ↓
prefix-cache-affinity-filter keeps locality
      unless warm endpoints are saturated
                ↓
token-load-scorer chooses least-loaded
      endpoint inside the valid warm set
                ↓
More prompt tokens are served from cache
                ↓
Less repeated prefix prefill recomputation
                ↓
Lower TTFT / lower queue growth
                ↓
Higher maximum stable request rate
and higher output throughput
```

A Precise Prefix Cache benchmark is incomplete if it only shows TTFT and throughput. It must prove the middle of this chain.

---

# 2. What Precise Prefix Cache Routing is

Precise Prefix Cache Routing answers one runtime question:

> **Which serving pod currently holds the reusable KV blocks for this request prefix?**

The router maintains actual per-pod KV-cache knowledge from cache events and uses that knowledge during endpoint selection:

```text
Request prefix
      ↓
Resolve matching KV blocks from the global per-pod cache index
      ↓
Identify cache-warm endpoints
      ↓
Apply prefix-cache affinity filtering
      ↓
Balance load among valid candidates
      ↓
Route to the selected pod
```

Its primary value is **cache locality and prefill recomputation avoidance across replicas**.

The UI and report should therefore organize the evaluation around:

> **Cache-state accuracy → warm-endpoint selection → prefix reuse → avoided prefill → service capacity.**

---

# 3. The most important experiment-design change

The upstream guide's published benchmark compares:

```text
Kubernetes Service / round-robin
            vs
llm-d Precise Prefix Routing
```

That is useful, but it does **not isolate the marginal value of precise cache-state knowledge** because the candidate also adds EPP routing, affinity logic, and token-load balancing.

For the Evaluate product, use three controlled arms whenever the selected goal is `Full Evaluation` or `Precise Value Isolation`:

```text
Arm A — RR Baseline
Stock Kubernetes Service / equivalent blind distribution

Arm B — Approx Prefix
EPP + approx-prefix-cache-producer
    + prefix-cache-affinity-filter
    + token-load-scorer

Arm C — Precise Prefix
EPP + precise-prefix-cache-producer
    + prefix-cache-affinity-filter
    + token-load-scorer
```

## Why three arms matter

They answer two different product questions:

```text
RR → Approx
How much does intelligent prefix/load-aware routing help?

Approx → Precise
How much does real KV state improve over routing-history heuristics?

RR → Precise
What is the total production value of the final precise stack?
```

## Strict parity rule between Approx and Precise

The only intended difference between Arm B and Arm C should be the source of prefix-match knowledge.

Lock:

- model,
- model-server image/version,
- replicas,
- tensor parallel size,
- accelerator allocation,
- vLLM/SGLang block/page size,
- prefix cache settings,
- `prefix-cache-affinity-filter`,
- `peakPrefillThroughput`,
- `token-load-scorer`,
- render/tokenization path,
- endpoint topology,
- workload,
- arrival process,
- rate ladder,
- seed,
- warmup/reset policy,
- benchmark duration,
- SLO definition.

Change only:

```text
Approx arm:
  approx-prefix-cache-producer

Precise arm:
  endpoint-notification-source
  precise-prefix-cache-producer
  exact KV-event index
```

This controlled design is the single most important change for making the report credible.

---

# 4. Keep the existing Evaluate landing page

The current top-level UX should remain task-oriented:

```text
Evaluate
 ├─ Benchmark Task A
 ├─ Benchmark Task B
 ├─ Benchmark Task C
 └─ [New Task]
```

Do **not** turn the landing page into a giant configuration page.

## Recommended task card/list fields

| Field | Example | Purpose |
|---|---|---|
| Task name | `H100 Qwen3-32B Precise Routing` | Human identifier |
| Status | `Ready / Benchmarking / Completed / Failed` | Lifecycle |
| Model | `Qwen/Qwen3-32B` | Context |
| Runtime | `vLLM` | Context |
| Accelerator | `16× H100` | Read from deployment |
| Replicas / TP | `8 replicas · TP2` | Routing topology |
| Experiment | `RR → Approx → Precise` | Most important comparison |
| Prefix workload | `150 groups · 6K shared prefix` | Reuse opportunity |
| Latest headline | `Stable Rate +X% · TTFT P99 -Y%` | Result summary |
| Precise evidence | `Index healthy · Locality 94%` | Mechanism proof |
| Created / Updated | timestamp | History |

### Card actions

- **Open**
- **Clone**
- **Rerun benchmark**
- **Generate / View Report**
- **Delete**

Do not expose ZMQ ports, Kubernetes selectors, or plugin YAML on the landing page.

---

# 5. New Task should be a full-page 4-step wizard

```text
1. Goal & Recommendation
        ↓
2. Candidate Configuration
        ↓
3. Benchmark Plan
        ↓
4. Review & Create
```

Deployment and benchmark execution happen after task creation on the task detail page.

A sticky right-side **Experiment Summary** remains visible throughout.

---

# 6. Data ownership: user input vs cluster input vs backend-derived data

This separation is essential to avoid the current “too many fields” problem.

## 6.1 Cluster-owned, read-only inputs

Evaluate reads from the already-selected Cluster:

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
cluster.networkPolicies
cluster.labels / topology
```

No Cluster configuration controls are shown here.

## 6.2 User-facing task inputs

Keep the primary form small:

```text
task name
goal / benchmark preset
model
runtime
replicas
TP (Advanced unless recommendation cannot infer it)
routing topology: Standalone / Gateway
benchmark workload preset
load plan / SLO profile
optional comparison arms
```

## 6.3 Precise-routing parameters are mostly backend-derived

These should be generated from the guide/preset and shown in an expandable **Precise Routing Details** section:

```text
blockSizeTokens
speculativeIndexing
kvEvents topicFilter
kvEvents concurrency
discoverPods
socketPort
replaySocketPort
index metrics enabled
prefixMatchInfoProducerName
peakPrefillThroughput
render URL / tokenizer endpoint
model-server KV event args
EPP replica count
```

The user should not have to know these values in order to run the normal workflow.

---

# 7. Current guide defaults that the backend should understand

The current reference GPU/vLLM path uses:

```yaml
model: Qwen/Qwen3-32B
replicas: 8
tensorParallel: 2
gpusPerReplica: 2
totalGpus: 16
modelServerBlockSize: 64
```

The current precise producer/router settings include:

```yaml
precisePrefix:
  blockSizeTokens: 64
  speculativeIndexing: true
  indexMetrics: true
  topicFilter: "kv@"
  kvEventConcurrency: 8
  discoverPods: true
  socketPort: 5556
  replaySocketPort: 5559

routing:
  producer: precise-prefix-cache-producer
  affinityFilter: prefix-cache-affinity-filter
  loadScorer: token-load-scorer
  peakPrefillThroughput: 15926  # reference Qwen3-32B / H100 / TP2 / chunk8192
```

Important compatibility rules:

1. Model-server `--block-size` / SGLang `--page-size` must match `blockSizeTokens` for this guide's precise indexing path.
2. Router tokenization/model configuration must match the actually served model.
3. `peakPrefillThroughput` is model × accelerator × TP × serving-config dependent and must be recalibrated outside the reference setup.
4. The current guide defaults EPP to a single replica because in-flight token accounting is local to each EPP process. The precise KV index itself can converge independently across EPP replicas, but the load gate is not safely shared in the current topology.
5. Intel XPU guide overlays are CI-sized and may use a smaller default model. A production XPU task must not silently inherit the H100 calibration or mismatched router model name.

---

# 8. Step 1 — Goal & Recommendation

## Location

Full-page wizard, Step 1.

## Read-only cluster card

```text
Current Cluster
16× H100                 Host RAM 2 TiB
Kubernetes Ready         Prometheus ✓
Gateway: Istio           Network policy ✓

[View Cluster]
```

## User inputs

| Field | Control | Required | Notes |
|---|---|---:|---|
| Task name | text | Yes | Auto-suggest from model + routing |
| Evaluation template | cards | Yes | `Precise Prefix Cache Routing` |
| Goal | cards | Yes | See presets below |

## Recommended goal presets

### A. Full Precise Evaluation — recommended

Runs the complete evidence chain:

1. deployment validation,
2. KV-event/index validation,
3. prefix-affinity functional test,
4. RR baseline,
5. Approx prefix arm,
6. Precise prefix arm,
7. load/capacity sweep,
8. optional churn/recovery test,
9. final report.

### B. Guide Reproduction

Reproduces the guide-shaped RR vs Precise workload and load ladder.

Good for:

- upstream comparison,
- regression validation,
- known hardware/reference environment.

Not sufficient by itself to isolate precise-vs-approx value.

### C. Precise Value Isolation

Runs:

```text
Approx Prefix vs Precise Prefix
```

This is the best choice when the engineering question is specifically:

> “Are real KV events worth the extra index/subscription complexity compared with heuristic prefix routing?”

### D. Routing Capacity

Focuses on saturation boundary, cache-locality behavior under load, and maximum stable request rate.

### E. Custom

Unlocks all workload and experiment parameters.

## Backend logic

```text
Cluster snapshot
 + guide compatibility matrix
 + model/runtime choice
 + accelerator profile
 + routing goal
          ↓
Recommended deployment profile
 + calibration status
 + allowed baselines
 + workload preset
 + compatibility warnings
```

## Recommendation status examples

```text
✓ Guide reference profile
Qwen3-32B · vLLM · 8 replicas · TP2 · H100
peakPrefillThroughput 15926 available
```

or

```text
△ Requires calibration
Intel B60 + Qwen3-32B + TP4 does not match the guide's H100 reference.
Precise routing can deploy, but peakPrefillThroughput should be measured on this hardware before a production-quality capacity report.
```

---

# 9. Step 2 — Candidate Configuration: Serving

The user configures the serving fleet once. Baseline arms are derived from it.

## User-facing fields

| Field | UI | Default source | Backend mapping |
|---|---|---|---|
| Model | searchable select | recommendation | model arg + router tokenizer model + benchmark model |
| Runtime | segmented | recommendation | vLLM / SGLang overlay |
| Replicas | integer | preset | model-server replicas |
| Tensor Parallel | integer, Advanced | recommendation | engine TP + devices/replica |
| Image | default/custom, Advanced | guide | runtime image |
| Max model length | Advanced | guide/runtime | model-server arg + workload validation |
| Max batched tokens | Advanced | guide/runtime | capacity + calibration context |
| Extra args | code editor, Advanced | empty | safe merged runtime args |

## Backend validation

Validate:

```text
accelerator count >= replicas × devicesPerReplica
model/runtime overlay supported
model context length >= benchmark request length
render/tokenizer supports selected API path
model name is consistent across server/router/benchmark
```

## UI compact summary

```text
Serving
Qwen/Qwen3-32B
vLLM · 8 replicas · TP2 · 16× H100
[Edit] [Advanced]
```

---

# 10. Step 2 — Candidate Configuration: Precise Routing

This is the core guide-specific section.

## Primary user-facing control

```text
Prefix Routing
● Precise KV-state routing     Recommended
○ Approximate prefix routing  Comparison only
○ No prefix affinity          Custom diagnostic
```

For a `Precise Prefix Cache Routing` task, Precise is selected and locked for the Candidate arm.

## Show a topology diagram instead of a large form

```text
Model Server Pods
  pod-0 ── ZMQ :5556 ─┐
  pod-1 ── ZMQ :5556 ─┤
  pod-2 ── ZMQ :5556 ─┤
  ...                  │
                       ▼
              EPP Precise Index
        block hash → resident pod(s)
                       │
Request → Render → Lookup → Affinity Filter
                       │
                       ▼
               Token Load Scorer
                       │
                       ▼
                Selected Pod
```

## Compact routing card

```text
Precise Prefix Routing
KV events        Enabled
Block size       64 tokens
Pod discovery    Enabled
Event socket     5556
Replay socket    5559
Index metrics    Enabled
Load gate        15,926 tok/s · calibrated

[View Precise Details]
```

## Advanced precise fields

| Parameter | Current guide default | User editable? | Notes |
|---|---:|---:|---|
| `blockSizeTokens` | 64 | Advanced | Must align with model-server block/page size for this guide |
| `speculativeIndexing` | true | Advanced | Index behavior |
| `enableMetrics` | true | Prefer locked on | Required for report evidence |
| `topicFilter` | `kv@` | Advanced | Subscriber topic filter |
| `concurrency` | 8 | Advanced | KV-event processing concurrency |
| `discoverPods` | true | Prefer locked on | Required for per-pod subscriptions |
| `socketPort` | 5556 | Advanced | Live KV-event ZMQ port |
| `replaySocketPort` | 5559 | Advanced | Replay/recovery path where supported |
| `peakPrefillThroughput` | 15926 reference | Yes via calibration | Hardware/model specific |
| EPP replicas | 1 | Advanced | Current load accounting constraint |

## Do not ask users to configure

- `prefixMatchInfoProducerName`,
- data-layer extractor wiring,
- plugin names,
- scheduler profile internals,
- InferencePool selector labels,
- ZMQ topic construction,
- environment-variable expansion,
- rendered Helm values.

These are backend outputs.

---

# 11. Step 2 — Tokenization / Render path

Precise routing must tokenize the incoming prompt before it can perform exact block lookup.

This is a functional dependency, not optional UI decoration.

## vLLM default path

Current guide behavior:

```text
EPP token-producer
      ↓ HTTP
precise-prefix-cache-routing-render Service
      ↓
Ready vLLM model-server pods expose /v1/*/render
```

The Service has no serving pods of its own in the default vLLM path; it fronts the model-server fleet.

## SGLang path

SGLang does not provide the same vLLM render endpoint, so a dedicated GPU-less render pool is used.

## UI presentation

Do not present this as a major configuration form.

Show resolved state:

```text
Tokenizer / Render
Mode            Shared render Service
Backend         vLLM render endpoint
Endpoint        Healthy
Model           Qwen/Qwen3-32B
P50 latency     3.8 ms
P99 latency     11.2 ms
```

## Why render latency must be measured

Render/tokenization is synchronous and sits on the routing request path. If it saturates, the benchmark may look like a model-serving problem even though the bottleneck is tokenization.

Therefore the report should include:

- render request rate,
- render latency P50/P90/P99 if observable,
- render errors,
- CPU utilization of render/model-server CPU path where relevant.

---

# 12. Step 2 — Routing topology

## User-facing inputs

```text
Routing Mode
● Standalone
○ Gateway
```

If Gateway:

```text
Gateway Provider
Istio / AgentGateway / GKE / supported provider
```

## Backend-derived runtime fields

Never ask the user for:

```text
PROVIDER_NAME
GATEWAY_CLASS
ENDPOINT_URL
ROUTER_STANDALONE_CHART
ROUTER_GATEWAY_CHART
release name
InferencePool selector
HTTPRoute internals
```

## Mapping

| User topology | Runtime endpoint | Benchmark gateway class |
|---|---|---|
| Standalone | EPP Service ClusterIP | `epponly` |
| Istio | Gateway address | `istio` |
| AgentGateway | Gateway address | provider-specific |
| GKE | Gateway address | `gke` |

---

# 13. Step 2 — Observability is mandatory by default

A precise-routing report is not credible without router/index evidence.

Show:

```text
Evidence Collection
✓ Benchmark request metrics
✓ EPP metrics
✓ Embedded precise KV-index metrics
✓ Model-server metrics
✓ Per-pod load metrics
✓ Routing diagnostics
✓ Resource metrics
```

Backend should enable router monitoring and model-server monitoring when supported.

Advanced users may disable optional sources, but the UI must immediately downgrade report quality:

```text
⚠ Precise index evidence disabled.
Performance can still be measured, but this run cannot prove that KV-event-driven routing caused the result.
```

---

# 14. Automatic experiment-arm derivation

Do not make the user configure three complete deployments manually.

## Candidate

User-selected Precise configuration.

## Derived Arm B — Approx Prefix

Clone Candidate and change only prefix-state producer:

```text
precise-prefix-cache-producer
        ↓ replace with
approx-prefix-cache-producer
```

Keep affinity filter and token-load scorer the same.

## Derived Arm A — RR

Use the same model-server fleet and bypass EPP scheduling through a stock/equivalent blind Service endpoint, matching the upstream guide comparison where feasible.

## Difference panel

```text
Experiment Arms

A. Round Robin
   Prefix knowledge       None
   Load-aware EPP         No

B. Approx Prefix
   Prefix knowledge       Routing-history heuristic
   Affinity filter        Same as Candidate
   Token-load scorer      Same as Candidate

C. Precise Prefix
   Prefix knowledge       Real KV events
   Affinity filter        Same
   Token-load scorer      Same
```

This is much easier to understand than three huge manifests.

---

# 15. Step 3 — Benchmark Plan

## Recommended preset

### `Full Precise Routing Evaluation`

Backend orchestrates six logical phases:

```text
Phase A  Path & Endpoint Smoke
Phase B  Precise Index Functional Validation
Phase C  Prefix Locality / Reuse Validation
Phase D  Controlled RR / Approx / Precise Comparison
Phase E  Load & Saturation Sweep
Phase F  Churn / Recovery Validation (recommended for full report)
```

The UI should show these as a benchmark plan, not expose every low-level inference-perf argument.

## User-facing fields

| Field | Control | Default |
|---|---|---|
| Benchmark preset | cards | Full Precise Evaluation |
| Workload profile | select | guide-specific shared-prefix |
| Comparison arms | checkboxes | RR + Approx + Precise |
| Load plan | Auto / Custom | Auto |
| Churn test | toggle | On for Full Evaluation |
| SLO profile | Default / Custom | Default |
| Repeats | Advanced integer | project default |
| Result name/tag | text | auto |

---

# 16. Guide-shaped benchmark preset

The current upstream guide's reference workload is intentionally designed to stress prefix routing under contention.

Use it as a named preset:

```text
Guide Precise Routing — Qwen3-32B / H100

Prefix groups          150
Shared system prefix   6000 tokens
Unique question        1200 tokens
Output                  1000 tokens
Arrival pattern         Poisson
Rate ladder             3 → 60 req/s
Replicas                8
TP                      2
```

The exact rate stages should be loaded from the benchmark profile rather than hard-coded in the UI implementation.

For other models/hardware, validate total context length before running.

## Important

A “guide reproduction” preset is not automatically a good production-capacity workload for every cluster. If the selected model has a smaller max context, automatically adapt or block the preset with a clear validation error.

---

# 17. Advanced workload fields

Keep under **Advanced Workload**.

| Field | Why it matters for Precise Prefix |
|---|---|
| Prefix groups | Cache-state diversity and placement pressure |
| Prompts/group | Reuse count per shared prefix |
| Shared prefix length | Cost of a routing miss / recompute |
| Unique question length | Non-reusable prefill work |
| Output length | Decode pressure and ITL trade-off |
| Prefix popularity distribution | Hot/cold locality realism |
| Arrival process | Contention shape |
| Rate stages | Saturation curve |
| Stage duration | Measurement confidence |
| Warmup | Cache/index warm state |
| Cache reset policy | Fair comparison |
| Seed | Reproducibility |
| Churn policy | Eviction / restart precision test |

---

# 18. Workloads that best expose Precise Prefix value

A good benchmark must create a meaningful decision between pods.

## 18.1 Long shared prefixes

Precise routing is more valuable when a wrong destination causes expensive prefill recomputation.

Prefer workloads where:

```text
shared prefix length >> unique suffix length
```

for the core locality test.

## 18.2 Many distinct prefix groups

If there is only one prefix group and every pod eventually caches it, the routing problem becomes trivial.

Use enough groups to create meaningful per-pod cache ownership.

## 18.3 Reuse across time

Each prefix group needs repeated requests. A workload with no repetition cannot prove prefix-cache routing value.

## 18.4 Contention

At very low load, RR, Approx, and Precise may all look acceptable.

The benchmark must reach the region where blind routing creates repeated prefill and queue growth.

## 18.5 Cache churn / eviction

This is especially important for isolating Precise vs Approx.

Approximate routing tracks historical scheduling affinity. Precise routing tracks actual cache state. A benchmark that includes eviction, cold endpoints, or pod restart is the strongest way to test whether exact state improves over stale heuristic knowledge.

Do not assume Precise will always win; measure it.

---

# 19. Phase A — Path & Endpoint Smoke

## Inputs

```text
deploymentId
resolved endpoint
model
API type
small request count
```

## Backend logic

1. Resolve endpoint from deployment.
2. Send a minimal OpenAI-compatible request.
3. Verify success.
4. Confirm expected model name.
5. Confirm response timing can be measured.
6. Confirm Prometheus scrape targets exist.

## Outputs

```yaml
smoke:
  endpointReachable: true
  modelMatched: true
  completionSucceeded: true
  metricsReachable: true
  ttftMs: 118
  e2eMs: 812
```

## UI

```text
Inference Path
✓ Endpoint reachable
✓ Model matched
✓ Completion successful
✓ Metrics reachable
TTFT 118 ms · E2E 812 ms
```

Failure blocks the rest of the benchmark.

---

# 20. Phase B — Precise Index Functional Validation

A running EPP does not mean Precise routing works.

This phase proves the event/index path.

## Inputs

```text
model-server pod list
expected KV-event port
expected replay port
router/EPP endpoint
known shared-prefix probe
metrics snapshot before probe
```

## Backend logic

### B1. Publisher readiness

For every serving pod:

- verify KV-event configuration is present,
- verify live socket port is reachable where network policy permits,
- verify topic identity maps to the routable inference endpoint,
- verify block size/page size is consistent.

### B2. Subscriber readiness

Verify the EPP discovers every serving pod and establishes the expected precise-data path.

### B3. Event activity

Send requests that allocate cache blocks and check that index admissions increase.

### B4. Lookup activity

Repeat a shared-prefix request and verify index lookup counters advance and matching blocks are observed.

### B5. Eviction/removal path

Where the test can safely create cache pressure, observe eviction/removal activity.

### B6. Replay path

If the selected runtime/version supports the replay socket, record availability and recovery behavior. Do not fail all precise benchmarks merely because replay is unavailable on an older runtime; mark capability explicitly.

## Outputs

```yaml
preciseIndexValidation:
  servingPodsExpected: 8
  servingPodsObserved: 8
  kvEventPublishersHealthy: 8
  subscribersHealthy: 8
  indexAdmissionsDelta: 12540
  indexEvictionsDelta: 218
  lookupRequestsDelta: 400
  matchedBlocksObserved: true
  lookupLatencyP99Ms: 1.7
  replaySupported: true
  replaySocketHealthy: true
```

## UI

```text
Precise KV Index
✓ 8 / 8 model-server publishers healthy
✓ 8 / 8 pod subscriptions active
✓ Index admissions observed
✓ Prefix lookup hits observed
✓ Lookup latency healthy
✓ Replay endpoint available

Precise Routing Functional ✓
```

---

# 21. Phase C — Prefix Locality / Reuse Validation

This phase proves that index knowledge affects routing.

## Test shape

Use several shared-prefix groups with repeated requests at low-to-moderate load so saturation fallback does not dominate.

Example conceptual sequence:

```text
Prefix A → first request → pod-2 computes and caches
Prefix A → second request → should prefer a warm holder
Prefix A → subsequent requests → should remain cache-local unless load gate says otherwise
```

## Inputs

- shared-prefix group IDs,
- request IDs,
- selected backend endpoint per request if tracing is available,
- cached prompt tokens,
- precise prefix match information / index evidence,
- in-flight token load.

## Outputs

Derived per group:

```yaml
prefixGroup:
  id: A
  requests: 20
  uniquePodsUsed: 2
  dominantPod: pod-2
  dominantPodShare: 0.90
  cacheWarmRouteShare: 0.95
  avgCachedPromptFraction: 0.82
```

## UI centerpiece — Prefix Group × Pod heatmap

This is one of the most valuable visualizations for Precise Prefix Routing.

```text
              pod0 pod1 pod2 pod3 pod4 ...
Prefix 001      ░    ░    █    ░    ░
Prefix 002      ░    █    ░    ░    ░
Prefix 003      ░    ░    ░    █    ░
...
```

For RR, the same heatmap should look scattered.

For Precise, groups should show stronger affinity while load remains healthy.

This visually explains the mechanism better than a generic “cache hit rate” card.

---

# 22. Phase D — Controlled RR / Approx / Precise comparison

## Goal

Separate:

- blind-routing penalty,
- heuristic prefix-affinity benefit,
- exact KV-state benefit.

## Run order

Avoid systematic warm-state bias.

Recommended options:

1. Reset cache state between arms and use identical warmup.
2. Randomize arm order across repeats.
3. Record exact reset/warmup policy in the report.

## Outputs per arm

```yaml
armResult:
  arm: precise
  offeredRate: 20
  achievedRps: ...
  successRate: ...
  inputTokensPerSec: ...
  outputTokensPerSec: ...
  ttftP50Ms: ...
  ttftP90Ms: ...
  ttftP99Ms: ...
  itlP50Ms: ...
  tpotP50Ms: ...
  cachedPromptTokensPerRequest: ...
  cachedPromptFraction: ...
  queueDepthP95: ...
  inflightTokensP95: ...
```

---

# 23. Phase E — Load & Saturation Sweep

The current routing stack intentionally balances cache affinity against load.

The benchmark must therefore show not only that routing is sticky, but that it **stops being blindly sticky when the warm endpoint is overloaded**.

## Important parameter

`peakPrefillThroughput` is used by the affinity filter's load gate.

The reference guide value is calibrated for its reference setup; different model/hardware/TP/chunk settings should be recalibrated.

## User-facing SLO fields

Expose only when `Custom SLO` is selected:

- minimum success rate,
- maximum TTFT P99,
- optional maximum E2E P99,
- optional queue-growth threshold.

## Maximum Stable Request Rate definition

Define it as the highest offered rate stage that:

1. meets success-rate SLO,
2. meets TTFT/E2E SLO,
3. shows no sustained queue growth / overload during the measurement window.

Store the exact rule and thresholds with the run.

## Core chart — performance frontier

Plot all three arms on the same load ladder:

### Chart A — Output throughput vs offered rate

```text
X = offered request rate
Y = output tokens/sec
Series = RR / Approx / Precise
```

### Chart B — TTFT P90/P99 vs offered rate

This shows exactly where blind/heuristic routing collapses and precise locality still holds.

### Chart C — Queue depth vs offered rate

This links latency collapse to saturation.

### Chart D — Cached prompt fraction vs offered rate

This proves whether locality survives as load rises.

---

# 24. Phase F — Cache Churn / Recovery Validation

This is recommended for `Full Precise Evaluation` because it best tests the **precision** claim rather than only general prefix affinity.

## Scenario F1 — cache eviction pressure

Increase active prefix groups / working set until block eviction occurs.

Measure:

- index eviction activity,
- whether subsequent lookups stop claiming evicted blocks,
- cached-token fraction after churn,
- TTFT impact,
- routing accuracy after churn.

## Scenario F2 — pod restart

Restart one serving pod under a controlled test.

Measure:

```text
pod unavailable
    ↓
index/subscriber state updates
    ↓
pod returns
    ↓
replay/live events rebuild cache knowledge
    ↓
cache-aware routing becomes healthy again
```

Report:

- detection time,
- subscriber recovery time,
- index recovery time,
- requests affected,
- incorrect/stale-locality decisions observed,
- replay usage where supported.

## Scenario F3 — scale-out cold pod

Optional advanced test:

Add a new cold serving pod and observe whether the routing stack balances load without falsely treating the pod as cache-warm.

---

# 25. Step 4 — Review & Create

## Left: experiment summary

```text
Environment
16× H100

Serving
Qwen3-32B · vLLM · 8 replicas · TP2

Candidate
Precise KV-state routing
block size 64 · events 5556 · replay 5559

Comparisons
RR + Approx Prefix + Precise Prefix

Benchmark
Full Precise Routing Evaluation
Guide shared-prefix + load sweep + churn
```

## Right: quality/precheck preview

```text
✓ Model / tokenizer identity consistent
✓ Block size consistent: 64
✓ 8 replicas × TP2 fits 16 GPUs
✓ Monitoring available
✓ Precise index metrics enabled
✓ KV-event pod discovery enabled
✓ Replay capability detected
✓ peakPrefillThroughput calibrated for this profile
✓ Three-arm comparison is controlled
```

Possible warning:

```text
△ peakPrefillThroughput is using a proxy/default value.
Capacity results can be collected, but saturation-aware affinity conclusions will be marked “not fully calibrated”.
```

Actions:

```text
[Back]
[Save Draft]
[Create & Deploy]
```

---

# 26. Task lifecycle after creation

Recommended task detail tabs:

```text
Overview | Deployment | Benchmark | Results | Report
```

Global state:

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

Detailed deployment state:

```text
PRECHECK
  ↓
ROUTER_DEPLOYING
  ↓
MODEL_DEPLOYING
  ↓
MODEL_READY
  ↓
RENDER_READY
  ↓
MONITORING_READY
  ↓
KV_EVENTS_VALIDATING
  ↓
INDEX_VALIDATING
  ↓
ROUTING_VALIDATING
  ↓
READY
```

---

# 27. Deployment precheck

No new user inputs are required.

## Required checks

| Category | Check |
|---|---|
| Cluster | API reachable |
| Accelerator | enough devices for replicas × TP |
| CRDs | required inference/Gateway resources present |
| Secret | model/HF secret available |
| Model | overlay/model supported |
| Context | workload fits model context |
| Router | guide/plugin config renderable |
| Model identity | serving model == tokenizer/render model == benchmark model |
| Block size | engine block/page size == precise `blockSizeTokens` |
| KV events | live socket port configured |
| Replay | capability detected where expected |
| Pod discovery | enabled for precise path |
| EPP replicas | current load-accounting constraint respected |
| Calibration | `peakPrefillThroughput` valid / measured / proxy status known |
| Render | render topology compatible with runtime |
| Monitoring | EPP + model-server metrics available |
| Network | EPP can reach per-pod KV-event sockets |

## Preflight UI

```text
Precise Routing Preflight
✓ 16× H100 available
✓ 8 replicas × TP2 valid
✓ Model identity consistent
✓ Block size 64 ↔ 64
✓ KV-event port 5556 configured
✓ Pod discovery enabled
✓ Index metrics enabled
✓ Render path valid
✓ Calibration valid
9 / 9 passed
```

Failure example:

```text
✕ Precise block-size mismatch
Model server: --block-size=32
Router index: blockSizeTokens=64

Exact cache lookup would not represent server block residency correctly.
[Edit Configuration]
```

Do not deploy when required consistency checks fail.

---

# 28. Backend deployment logic

## Router deployment

Resolve semantic task config into the current guide's router values stack.

Conceptually:

```text
base router values
 + guide precise routing values
 + monitoring values
 + topology/provider values
 + task overrides
        ↓
rendered router deployment
```

Required logical plugin/data flow:

```text
endpoint-notification-source
        ↓
precise-prefix-cache-producer
        ↓
PrefixMatchInfo
        ↓
prefix-cache-affinity-filter
        ↓
Candidate endpoint set
        ↓
token-load-scorer
        ↓
Selected endpoint
```

The `inflight-load-producer` feeds load information used by the routing stack.

## Model-server deployment

For every serving pod, ensure the engine starts with KV-event publishing enabled.

Conceptual vLLM config:

```text
--block-size 64
--kv-events-config {
  enable_kv_cache_events: true,
  publisher: zmq,
  endpoint: $(KV_EVENTS_ENDPOINT),
  topic: kv@$(POD_IP):$(POD_PORT)@<model>
}

KV_EVENTS_ENDPOINT=tcp://*:5556
```

Do not ask the user to type the topic string.

## Render deployment

Resolve runtime:

```text
vLLM → Service fronts Ready model-server render endpoints
SGLang → dedicated standalone render pool
```

## Monitoring

Enable:

- EPP `/metrics`,
- embedded precise KV-index metrics,
- model-server metrics,
- per-pod resource metrics.

---

# 29. Deployment page UI

Use a timeline rather than raw Kubernetes output:

```text
Preflight              ✓  1.1s
Router                 ✓  22s
Model Servers          ✓  4m12s
Render                 ✓  3s
Monitoring             ✓  7s
KV Event Publishers    ✓  8 / 8
Precise Index          ●  validating
Routing Probe          ○
```

Runtime facts:

```text
Model servers     8 / 8 Ready
Accelerators      16× H100
EPP replicas      1
Render endpoint   Ready
KV publishers     8 / 8
Index lookups     Pending probe
Endpoint          http://...
```

Expandable tools:

- View logs
- View Kubernetes resources
- View generated YAML
- Download resolved config
- View router plugin graph
- View metric targets

---

# 30. Validation levels

Precise deployment success should have six levels.

## Level 1 — Infrastructure

- pods ready,
- services ready,
- gateway/route ready,
- monitoring scrape targets ready.

## Level 2 — Inference path

- API reachable,
- correct model,
- successful request.

## Level 3 — Render/tokenization path

- render endpoint reachable,
- tokenization succeeds,
- model/tokenizer identity matches,
- latency recorded.

## Level 4 — KV-event path

- every serving pod expected,
- every publisher observable,
- subscriptions established,
- admissions increase after probe.

## Level 5 — Index lookup path

- lookup request counters increase,
- matched prefix blocks appear after a repeat,
- lookup latency available.

## Level 6 — Routing behavior

- repeated prefix is sent to a warm holder when load allows,
- cached prompt tokens increase,
- no obvious stale-route behavior.

Only after all required levels pass should the task become:

```text
Benchmark Ready
Precise Prefix Routing functionality verified
```

---

# 31. Runtime request flow — inputs and outputs at each stage

This section defines the core backend observability model.

## Stage R1 — Request admission

### Input

```yaml
request:
  model: Qwen/Qwen3-32B
  prompt/messages: ...
  max_tokens: ...
  streaming: true
```

### Backend logic

- parse request,
- resolve target model,
- create scheduling context.

### Output

```yaml
requestContext:
  requestId: ...
  targetModel: Qwen/Qwen3-32B
```

## Stage R2 — Tokenization / render

### Input

- prompt/messages,
- target model.

### Backend logic

Call render/tokenization backend to obtain exact token IDs.

### Output

```yaml
tokenizedPrompt:
  tokenCount: 7200
  blockSize: 64
  blockCount: 112
  partialBlockTokens: 32
```

### Metrics

- render latency,
- render errors,
- token count.

## Stage R3 — Precise index lookup

### Input

- tokenized prompt blocks,
- global per-pod block index.

### Backend logic

Find contiguous cached prefix blocks by endpoint.

### Output conceptually

```yaml
prefixMatchInfo:
  pod-0: 0.00
  pod-1: 0.84
  pod-2: 0.34
  pod-3: 0.00
```

The exact internal representation may differ; the UI/report should normalize it into a cache-locality view.

### Metrics

- index lookup request count,
- matched blocks,
- best-pod contiguous match length,
- lookup latency.

## Stage R4 — Affinity filter

### Input

- prefix match info,
- current in-flight load,
- calibrated `peakPrefillThroughput`.

### Backend logic

Prefer cache-warm endpoints, but bypass an overloaded warm set when predicted prefill delay makes it worse than using a colder endpoint.

### Output

```yaml
affinityDecision:
  warmCandidates: [pod-1]
  eligibleCandidates: [pod-1]
  loadGateTriggered: false
```

or under saturation:

```yaml
affinityDecision:
  warmCandidates: [pod-1]
  eligibleCandidates: [pod-1, pod-3, pod-4]
  loadGateTriggered: true
```

## Stage R5 — Token-load scoring

### Input

- eligible endpoints,
- per-endpoint in-flight token load.

### Backend logic

Choose least token-loaded endpoint among the valid candidates.

### Output

```yaml
routingDecision:
  selectedEndpoint: pod-1
  inflightTokensAtDecision: 13840
  cacheWarm: true
```

## Stage R6 — Model execution

### Input

- selected endpoint,
- original inference request.

### Backend logic

Model server performs cached prefill + remaining prefill + decode.

### Output

- completion stream,
- cached prompt token count,
- TTFT,
- TPOT/ITL,
- output tokens.

---

# 32. Benchmark execution architecture

A benchmark run starts from the saved task/deployment, not a second giant form.

```text
benchmarkRun.deploymentId
        ↓
Resolve deployment + experiment arms
        ↓
Validate metric sources
        ↓
Render workload profile
        ↓
Prepare benchmark workspace / harness
        ↓
Run warmup / reset policy
        ↓
Execute arm(s) and rate stages
        ↓
Scrape EPP + model-server + resource metrics
        ↓
Collect inference-perf results
        ↓
Join request, routing, cache, and pod evidence
        ↓
Compute normalized / derived metrics
        ↓
Run validity gates
        ↓
Persist result model
        ↓
Generate report
```

Backend-resolved fields:

```text
namespace
endpoint URL(s) per arm
gateway class
model
runtime
harness
workload profile
router metric endpoint
model-server metric targets
comparison arm configs
```

The user should not re-enter them.

---

# 33. Benchmark live UI

Keep live telemetry intentionally light.

## Header

```text
Current arm             Precise Prefix
Current offered rate    30 req/s
Requests completed      842 / 1200
Success rate            99.9%
Current phase           Load Sweep
```

## Four live charts

### 1. Output throughput over time

### 2. TTFT P99 over time

### 3. Queue depth / in-flight tokens over time

### 4. Cached prompt fraction over time

Do not show the full index diagnostic dashboard during the run. Deep analysis belongs in Results.

---

# 34. Benchmark validity gates

Before labeling a run valid, automatically evaluate the following.

## 34.1 Experiment parity

For compared arms, verify:

- same model,
- same runtime/image,
- same replicas,
- same TP,
- same block/page size,
- same model-server cache settings,
- same render/tokenizer model,
- same workload,
- same rate stages,
- same prompt/output lengths,
- same reset/warmup policy,
- same seed policy.

## 34.2 Precise functionality

Require:

- KV-event publishers healthy,
- pod subscription coverage complete,
- index admissions observed,
- lookup requests observed,
- matched blocks observed in a reuse workload,
- block-size/model identity consistency.

## 34.3 Reuse opportunity

A benchmark cannot prove prefix routing value if:

- no prefixes repeat,
- prefixes are too short to matter,
- all requests are unique,
- only one serving endpoint exists.

Mark such runs:

```text
Valid performance run, but insufficient prefix-routing opportunity.
```

## 34.4 Saturation coverage

For capacity conclusions, the load sweep should cross or approach a saturation boundary. If every arm stays far below capacity, do not claim a maximum stable rate.

## 34.5 Calibration validity

Store:

```text
calibration status = measured / guide-reference / proxy / unknown
```

If proxy/unknown, affinity-load trade-off conclusions must be qualified.

## 34.6 Runtime integrity

- enough successful requests,
- no unintended pod restarts,
- metrics coverage complete enough,
- no harness failure,
- comparable run durations.

---

# 35. Results information architecture

Use five tabs/sections inside Results:

```text
Overview
Routing & Cache
Performance
Per-Pod & Resources
Diagnostics
```

The first screen must answer the business/engineering verdict; deeper sections prove it.

---

# 36. Results — Overview headline KPIs

Recommended six primary KPIs:

1. **Maximum Stable Request Rate**
2. **Peak / Stable Output Throughput**
3. **TTFT P99** at the selected comparison point
4. **Effective Cached Prompt Fraction**
5. **Prefill Recomputation Avoided**
6. **Success Rate**

Optional seventh:

7. **Router Scheduling Overhead P99**

## Comparison format

Use three-arm comparison where available:

| Metric | RR | Approx | Precise | Precise vs RR | Precise vs Approx |
|---|---:|---:|---:|---:|---:|
| Max stable rate | ... | ... | ... | ... | ... |
| Output tok/s | ... | ... | ... | ... | ... |
| TTFT P99 | ... | ... | ... | ... | ... |
| Cached prompt fraction | ... | ... | ... | ... | ... |
| Recompute tokens/request | ... | ... | ... | ... | ... |
| Success rate | ... | ... | ... | ... | ... |

This directly separates total value from precise-only value.

---

# 37. The best “Precise Value” headline metrics

The following are more meaningful than a generic cache-hit percentage.

## 37.1 Effective Cached Prompt Fraction

Preferred calculation from request-level or aggregated serving metrics:

```text
cached prompt tokens / total prompt tokens
```

Report mean plus P50/P90 distribution where possible.

## 37.2 Recomputed Prompt Tokens

```text
recomputed_prompt_tokens
  = total_prompt_tokens - cached_prompt_tokens
```

This gives a direct estimate of expensive prefill work that still had to execute.

## 37.3 Prefill Recomputation Avoided by Precise

Compare identical workload arms:

```text
avoided_recompute_tokens
  = recomputed_tokens_approx - recomputed_tokens_precise
```

and:

```text
avoided_recompute_ratio
  = avoided_recompute_tokens / recomputed_tokens_approx
```

This is one of the clearest metrics for Precise-vs-Approx value.

## 37.4 Cache-Warm Routing Share

If routing traces / endpoint-selection evidence are available:

```text
requests routed to an endpoint holding the best known prefix
-----------------------------------------------------------
requests with at least one valid warm endpoint
```

If the load gate deliberately bypasses a warm endpoint because it is saturated, classify that separately rather than calling it a routing error.

## 37.5 Prefix Stickiness

For each prefix group:

```text
dominant endpoint requests / total requests in group
```

Use as a diagnostic, not as a universal objective: 100% stickiness is not always good under saturation.

---

# 38. Existing EPP / precise index metrics to collect

Prefer current `llm_d_epp_*` metric names in new dashboards.

## Request / latency

Useful current metrics include:

```text
llm_d_epp_request_total
llm_d_epp_request_error_total
llm_d_epp_request_duration_seconds
llm_d_epp_request_input_tokens
llm_d_epp_request_output_tokens
llm_d_epp_request_cached_tokens
llm_d_epp_request_running
llm_d_epp_request_ttft_seconds
llm_d_epp_request_streaming_tpot_seconds
llm_d_epp_request_streaming_itl_seconds
```

## Pool / scheduler

```text
llm_d_epp_average_kv_cache_utilization
llm_d_epp_average_queue_size
llm_d_epp_average_running_requests
llm_d_epp_std_dev_kv_cache_utilization
llm_d_epp_std_dev_queue_size
llm_d_epp_ready_endpoints
llm_d_epp_per_endpoint_queue_size
llm_d_epp_scheduler_e2e_duration_seconds
llm_d_epp_scheduler_attempts_total
llm_d_epp_plugin_duration_seconds
```

## In-flight load

```text
llm_d_epp_inflight_requests
llm_d_epp_inflight_tokens
```

These are especially useful for showing the affinity/load trade-off per endpoint.

## Precise embedded KV-index metrics

With index metrics enabled:

```text
llm_d_epp_kv_cache_index_admissions_total
llm_d_epp_kv_cache_index_evictions_total
llm_d_epp_kv_cache_index_lookup_requests_total
llm_d_epp_kv_cache_index_lookup_hits_total
llm_d_epp_kv_cache_index_max_pod_hit_count_total
llm_d_epp_kv_cache_index_lookup_latency_seconds
llm_d_epp_kv_cache_events_dedup_removed_hashes_suppressed_total
llm_d_epp_kv_cache_events_dedup_removed_hashes_forwarded_total
```

### Important metric-semantics warning

Do **not** blindly calculate:

```text
lookup_hits_total / lookup_requests_total
```

and label it “hit rate” unless the exact counter semantics are normalized correctly. `lookup_hits_total` represents matched contiguous prefix blocks, not simply “number of requests that hit”.

Safer derived metrics include:

```text
matched_blocks_per_lookup
  = Δlookup_hits_total / Δlookup_requests_total

best_pod_blocks_per_lookup
  = Δmax_pod_hit_count_total / Δlookup_requests_total
```

For a user-facing cache percentage, prefer request cached-token metrics or trace-level prefix-match fractions.

---

# 39. Results — Routing & Cache

This should be the guide-specific centerpiece.

## KPI row

```text
Cached Prompt Fraction
Recompute Tokens / Request
Cache-Warm Route Share
Matched Blocks / Lookup
Index Lookup P99
KV Event Coverage
```

## Chart 1 — Prefix Group × Pod routing heatmap

Purpose: visualize locality.

Controls:

```text
Arm: RR / Approx / Precise
Rate stage: select
Metric: request count / cached fraction / TTFT
```

## Chart 2 — Cached Prompt Fraction distribution

Box/violin/histogram by arm.

This proves whether routing choices materially increase cache reuse.

## Chart 3 — Recomputed Prompt Tokens vs Offered Rate

```text
X = offered rate
Y = recomputed prompt tokens/sec
Series = RR / Approx / Precise
```

This is one of the strongest causal charts.

## Chart 4 — Index activity over time

Overlay:

- admissions/sec,
- evictions/sec,
- lookups/sec,
- matched blocks/lookup.

This explains churn periods.

## Chart 5 — Affinity vs load behavior

For selected pods/time:

- cached-prefix match,
- in-flight tokens,
- queue depth,
- request assignments.

This helps prove that the filter is not simply pinning everything to one warm pod.

---

# 40. Results — Performance

## Primary charts

### 40.1 Output throughput vs offered rate

Three-arm comparison.

### 40.2 TTFT P50/P90/P99 vs offered rate

TTFT is the most important latency metric for prefix-recompute savings.

### 40.3 Achieved request rate vs offered rate

Shows saturation and queue collapse.

### 40.4 ITL / TPOT vs offered rate

This must be shown because affinity routing may trade slightly worse decode token latency for much better TTFT and fleet throughput.

Do not hide this trade-off.

### 40.5 Success rate vs offered rate

Needed for stable-rate definition.

---

# 41. Results — Per-Pod & Resources

Precise routing changes **where work lands**, so per-pod evidence matters.

## Per-pod table

| Pod | Requests | Prompt tok/s | Cached tok/s | Recompute tok/s | Output tok/s | Queue P95 | Inflight tok P95 | KV util | GPU/XPU util |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|

## Charts

### A. Per-pod request assignments over time

### B. Per-pod in-flight tokens over time

### C. Per-pod cached prompt fraction

### D. GPU/XPU utilization and memory

### E. CPU utilization for render/tokenization path

## Interpretation

A healthy precise-routing result may show **less even request counts** than RR, because requests are intentionally grouped by cache locality.

Therefore do not use request-count balance alone as a “fairness” success criterion.

The better question is:

> Did token load remain controlled while expensive prefix recomputation fell?

---

# 42. Results — Diagnostics

Automatically generate explanations from evidence.

## Diagnostic A — Precise index not receiving events

Trigger:

```text
index admissions ≈ 0
while inference requests > 0
```

Possible causes:

- KV events not enabled,
- wrong socket port,
- network policy blocks ZMQ,
- pod discovery mismatch,
- topic identity does not match endpoints.

## Diagnostic B — lookups happen but matched blocks stay near zero

Possible causes:

- workload has no repeated prefixes,
- tokenizer/model mismatch,
- block-size mismatch,
- cache is constantly evicted,
- wrong hash/index semantics.

## Diagnostic C — matched prefixes exist but cached request tokens stay low

Possible causes:

- routing is not selecting a holder,
- warm endpoint is legitimately bypassed due to load,
- engine cache state changed faster than expected,
- endpoint-selection telemetry mismatch.

## Diagnostic D — Precise improves cache reuse but TTFT does not improve

Investigate:

- render/tokenization latency,
- unique suffix dominates prefill,
- decode dominates total latency,
- hardware not prefill-bound,
- router scheduling overhead,
- load too low for recompute savings to matter.

## Diagnostic E — Precise TTFT improves but ITL worsens

Likely explanation:

- more concurrent work is intentionally packed on cache-warm pods.

Show the magnitude and whether the overall throughput/stable-rate gain justifies it.

## Diagnostic F — Precise vs Approx shows little difference

This may be a valid result.

Potential reasons:

- cache state is stable enough that scheduling history approximates reality well,
- very little eviction/churn,
- low load,
- too few prefix groups,
- every pod eventually caches all hot prefixes.

Recommendation:

Run the churn/eviction phase before concluding precise indexing has no incremental value.

---

# 43. Result quality labels

Every displayed metric should carry a quality source:

```text
observed
calculated
derived
estimated
unavailable
```

Examples:

| Metric | Quality |
|---|---|
| TTFT P99 | observed |
| request cached tokens | observed |
| matched blocks / lookup | calculated from observed counters |
| recomputed prompt tokens | derived |
| cache-warm route share | derived from routing trace + index state |
| avoided prefill FLOPs | estimated unless hardware model exists |

Do not silently present estimated causal metrics as direct measurements.

---

# 44. Recommended Results Overview layout

```text
┌───────────────────────────────────────────────────────────────┐
│ Verdict                                                       │
│ Precise routing increased stable capacity by X% vs RR and    │
│ Y% vs Approx, driven by Z% fewer recomputed prompt tokens.    │
└───────────────────────────────────────────────────────────────┘

┌──────────────┬──────────────┬──────────────┬──────────────┐
│ Stable Rate  │ TTFT P99     │ Cached       │ Recompute    │
│ +X%          │ -Y%          │ Prompt +Z pp │ -W%          │
└──────────────┴──────────────┴──────────────┴──────────────┘

Experiment Delta
RR → Approx → Precise

[Throughput vs Rate]
[TTFT P99 vs Rate]

Why it changed
[Index Healthy] → [Warm Routing ↑] → [Recompute ↓] → [Queue ↓]

Trade-offs
ITL +a% · Router P99 overhead b ms · Render P99 c ms
```

This gives the user an answer first and evidence second.

---

# 45. “Maximum value” UI: the four visuals that matter most

If screen space is limited, prioritize these four.

## 1. Prefix Group × Pod heatmap

Why: instantly shows whether routing is scattered or cache-local.

## 2. Recomputed Prompt Tokens vs Offered Rate

Why: directly connects cache locality to avoided prefill work.

## 3. TTFT P99 + Output Throughput vs Offered Rate

Why: shows the actual service-capacity payoff.

## 4. Cache Warmth vs Pod Load timeline

Why: proves precise affinity is load-aware rather than blindly sticky.

Everything else can be secondary/detail views.

---

# 46. Benchmark data that should be collected but not necessarily shown by default

## Request-level

- request ID,
- prefix group ID,
- input token count,
- output token count,
- cached prompt tokens,
- TTFT,
- ITL/TPOT,
- E2E,
- status/error,
- selected endpoint if available.

## Routing-level

- index lookup latency,
- best known cached prefix length,
- warm candidate set if traceable,
- load gate triggered/not triggered if traceable,
- selected endpoint,
- in-flight tokens at decision time.

## Index-level

- admissions,
- evictions,
- lookup requests,
- matched blocks,
- max-pod matched blocks,
- event dedup counters,
- subscription/replay health from logs/status where metrics do not expose them.

## Model-server

- queue depth,
- running requests,
- KV utilization,
- prompt throughput,
- generation throughput,
- GPU/XPU utilization,
- HBM memory,
- CPU utilization.

## Render/tokenization

- request count,
- latency,
- errors,
- CPU.

## Benchmark harness

- offered rate,
- achieved rate,
- arrival timestamps,
- request completion,
- workload seed,
- stage duration.

---

# 47. Derived metric definitions

Persist formulas with the run/report version.

## Cached Prompt Fraction

```text
sum(cached_prompt_tokens) / sum(input_prompt_tokens)
```

## Recomputed Prompt Tokens

```text
sum(input_prompt_tokens - cached_prompt_tokens)
```

## Recompute Tokens / Request

```text
recomputed_prompt_tokens / successful_requests
```

## Precise Recompute Savings vs Approx

```text
(recompute_approx - recompute_precise) / recompute_approx
```

## Precise Recompute Savings vs RR

```text
(recompute_rr - recompute_precise) / recompute_rr
```

## Matched Blocks per Lookup

```text
Δkv_cache_index_lookup_hits_total
--------------------------------
Δkv_cache_index_lookup_requests_total
```

Use the metric name “matched blocks / lookup”, not “hit rate”.

## Best-Pod Matched Blocks per Lookup

```text
Δkv_cache_index_max_pod_hit_count_total
---------------------------------------
Δkv_cache_index_lookup_requests_total
```

## Prefix Dominant-Pod Share

For prefix group `g`:

```text
max_p requests(g, p) / requests(g)
```

## Maximum Stable Request Rate

Highest offered stage satisfying configured success/latency/queue-stability gates.

---

# 48. Report structure

The generated report should be substantially more complete than the upstream minimal benchmark markdown.

Recommended sections:

```text
1. Executive Summary
2. Test Environment
3. Software Bill of Materials
4. Experiment Arms / Configuration Diff
5. Precise Routing Architecture
6. Benchmark Methodology
7. Deployment & Functional Validation
8. KV Event / Index Health
9. Routing Locality Evidence
10. Prefill Recomputation Evidence
11. Performance & Capacity
12. Per-Pod Load / Resource Analysis
13. Routing / Render Overhead
14. Cache Churn & Recovery
15. Trade-offs
16. Validity / Limitations
17. Conclusion & Recommendation
18. Reproducibility Artifacts
```

---

# 49. Report Section 1 — Executive Summary

Start with an automatically generated verdict, supported by the strongest observed metrics.

Example template:

```text
Under the selected shared-prefix workload, Precise Prefix Routing increased the maximum stable request rate by <X>% versus round-robin and <Y>% versus approximate prefix routing. The primary mechanism was a <Z>% reduction in recomputed prompt tokens, supported by healthy KV-event ingestion, exact prefix-index lookups, and a higher cached-prompt fraction. TTFT P99 improved by <A>% while ITL changed by <B>%, showing the expected trade-off between stronger cache locality and per-token decode contention.
```

Only state mechanisms supported by collected evidence.

---

# 50. Report Section 2 — Test Environment

Read-only Cluster snapshot:

- cluster ID/name,
- Kubernetes version,
- provider,
- nodes used,
- accelerator vendor/model/count,
- host CPU/RAM relevant to render/index processing,
- network topology if material.

Serving topology:

- replica count,
- TP,
- devices/replica,
- total devices,
- routing topology,
- EPP replicas.

---

# 51. Report Section 3 — Software Bill of Materials

Record:

- llm-d ref/commit,
- llm-d-router image tag/digest,
- llm-d-benchmark ref/commit,
- inference-perf version,
- vLLM/SGLang version,
- model image digest,
- Gateway API Inference Extension version,
- router chart version,
- provider/gateway version if relevant,
- accelerator driver/runtime version where available.

This matters because precise event/replay behavior can change across versions.

---

# 52. Report Section 4 — Experiment Configuration Diff

Use a compact diff, not three complete manifests.

| Parameter | RR | Approx | Precise |
|---|---|---|---|
| Model server | same | same | same |
| Replicas / TP | same | same | same |
| Prefix cache | same | same | same |
| EPP | bypass | enabled | enabled |
| Prefix knowledge | none | heuristic | KV events |
| Affinity filter | none | same | same |
| Token-load scorer | none / N/A | same | same |
| Block size | same | same | same |
| Load gate | N/A | same | same |

Then include the precise advanced config snapshot:

```text
blockSizeTokens=64
speculativeIndexing=true
discoverPods=true
socketPort=5556
replaySocketPort=5559
indexMetrics=true
peakPrefillThroughput=<value + calibration status>
```

---

# 53. Report Section 5 — Precise Routing Architecture

Include a generated architecture diagram:

```text
                         ┌────────────────────┐
Request ──▶ Router/EPP ─▶│ Render / Tokenizer │
                         └─────────┬──────────┘
                                   │ token IDs
                                   ▼
                    ┌──────────────────────────┐
                    │ Precise KV Block Index   │
                    │ hash → resident pod(s)   │
                    └───────────┬──────────────┘
                                │
                      Prefix Match Info
                                │
                                ▼
                    Prefix Cache Affinity Filter
                                │
                    cache locality + load gate
                                │
                                ▼
                       Token Load Scorer
                                │
                                ▼
                         Selected Model Pod

Model Pod 0 ── KV events :5556 ─┐
Model Pod 1 ── KV events :5556 ─┼──▶ Precise Index
...                              │
```

This makes the report understandable without reading plugin YAML.

---

# 54. Report Section 6 — Benchmark Methodology

Include:

## Workload

- profile name,
- prefix groups,
- prompts/group,
- prefix length,
- unique question length,
- output length,
- prefix popularity distribution,
- total requests,
- streaming/non-streaming.

## Load

- arrival pattern,
- every offered rate stage,
- duration per stage,
- warmup,
- repeats,
- seed.

## Cache/index state policy

- reset between arms?
- warmup before measurement?
- randomized arm order?
- pod restart/churn introduced?

## Stable-rate SLO

State exact success, TTFT, E2E, and queue-growth criteria.

---

# 55. Report Section 7 — Deployment & Functional Validation

Pass/fail table:

| Check | Result |
|---|---|
| Model servers Ready | ✓ |
| Endpoint smoke | ✓ |
| Render/tokenization | ✓ |
| Model identity | ✓ |
| Block size match | ✓ |
| KV publishers | 8/8 |
| KV subscriptions | 8/8 |
| Index admissions | ✓ |
| Index lookup matches | ✓ |
| Metrics | ✓ |
| Calibration | measured/reference/proxy |

A performance report without this table should be considered incomplete.

---

# 56. Report Section 8 — KV Event & Index Health

Include:

- publisher coverage,
- subscription coverage,
- admissions/sec,
- evictions/sec,
- lookups/sec,
- matched blocks/lookup,
- best-pod blocks/lookup,
- lookup latency P50/P90/P99,
- replay support/health,
- dedup removal counters where relevant.

Charts:

1. Index activity timeline.
2. Lookup latency distribution.
3. Publisher/subscriber health matrix.

---

# 57. Report Section 9 — Routing Locality Evidence

This section is essential to proving Precise behavior.

Include:

- Prefix Group × Pod heatmap for RR, Approx, Precise,
- cache-warm routing share,
- dominant-pod share distribution,
- cached prompt fraction by prefix group,
- load-gate bypass count/share if observable.

Interpretation should distinguish:

```text
healthy locality
vs
unhealthy overload concentration
```

---

# 58. Report Section 10 — Prefill Recomputation Evidence

This is the bridge between routing behavior and performance.

Include:

- total prompt tokens,
- cached prompt tokens,
- recomputed prompt tokens,
- recompute tokens/request,
- recompute tokens/sec,
- Precise savings vs RR,
- Precise savings vs Approx.

Best chart:

```text
Recomputed prompt tokens/sec vs offered rate
```

A report that shows only “cache hit” without quantifying avoided recompute misses the main economic/compute value.

---

# 59. Report Section 11 — Performance & Capacity

Include:

- achieved requests/sec,
- output tokens/sec,
- input/prompt tokens/sec,
- TTFT P50/P90/P99,
- E2E P50/P90/P99,
- TPOT/ITL,
- success rate,
- max stable rate,
- saturation onset.

Charts:

1. output tok/s vs offered rate,
2. achieved RPS vs offered rate,
3. TTFT P90/P99 vs offered rate,
4. ITL/TPOT vs offered rate,
5. success rate vs offered rate.

---

# 60. Report Section 12 — Per-Pod Load / Resource Analysis

Include:

- request assignments,
- in-flight tokens,
- queue depth,
- cached prompt fraction,
- KV utilization,
- GPU/XPU utilization,
- HBM usage,
- CPU usage.

Explain whether Precise traded perfectly even request distribution for lower total prefill work.

---

# 61. Report Section 13 — Router and Render Overhead

Precise routing adds work to the request path.

Measure where possible:

- EPP scheduler end-to-end latency,
- precise index lookup latency,
- plugin execution latency,
- render/tokenization latency,
- EPP CPU/memory,
- render CPU/memory.

Report overhead as both absolute and relative:

```text
Routing overhead P99 = 2.1 ms
TTFT saved P99       = 3800 ms
Benefit / overhead   >> 1
```

This is a much stronger production argument than ignoring routing cost.

---

# 62. Report Section 14 — Churn & Recovery

If enabled, show:

- eviction period,
- pod restart timestamp,
- cache/index state transition,
- recovery time,
- replay behavior,
- affected requests,
- TTFT/cache-locality during recovery.

This section is particularly important when trying to justify **precise** over **approximate** routing.

---

# 63. Report Section 15 — Trade-offs

Explicitly report negative changes.

Examples:

- ITL increase,
- uneven request counts across pods,
- added EPP CPU,
- render CPU contention,
- ZMQ/event processing overhead,
- calibration requirement,
- single-EPP load-accounting limitation in the current default stack.

Do not hide these behind the headline throughput gain.

---

# 64. Report Section 16 — Validity & Limitations

Automatically list:

- calibration status,
- missing metrics,
- unsupported replay path,
- insufficient saturation coverage,
- insufficient prefix reuse,
- model/context adaptations,
- run restarts,
- baseline parity violations,
- external cluster noise if detected.

Every report gets a quality badge:

```text
High Confidence
Moderate Confidence
Exploratory / Incomplete Evidence
```

with explicit reasons.

---

# 65. Report Section 17 — Conclusion & Recommendation

The conclusion should answer three separate questions:

## A. Is prefix-aware routing valuable at all?

Use RR → Approx/Precise.

## B. Is Precise better than Approx on this workload?

Use Approx → Precise.

## C. Is the added operational complexity justified?

Use:

- recompute savings,
- stable-rate gain,
- TTFT gain,
- routing/render overhead,
- recovery correctness,
- calibration/operations burden.

Example recommendation categories:

```text
Strongly Recommended
Recommended for repeated-prefix / high-prefill workloads
Marginal benefit over Approx in current workload
Not demonstrated — workload insufficient
Not recommended — overhead exceeds measured benefit
```

---

# 66. Report Section 18 — Reproducibility Artifacts

Attach or link:

- resolved task config,
- generated router values,
- model-server manifest/patch,
- benchmark profile,
- raw inference-perf output,
- normalized results JSON,
- Prometheus query bundle,
- metric snapshots,
- logs around validation/churn,
- software BOM,
- config hash,
- report-generation version.

---

# 67. Suggested backend result schema

```yaml
preciseRoutingEvaluation:
  metadata:
    taskId: ...
    runId: ...
    createdAt: ...
    guideRef: ...
    configHash: ...

  environment:
    clusterId: ...
    accelerators:
      vendor: NVIDIA
      model: H100
      count: 16
    runtime: vllm
    model: Qwen/Qwen3-32B
    replicas: 8
    tensorParallel: 2

  preciseConfig:
    blockSizeTokens: 64
    speculativeIndexing: true
    eventSocketPort: 5556
    replaySocketPort: 5559
    discoverPods: true
    eventConcurrency: 8
    indexMetrics: true
    peakPrefillThroughput: 15926
    calibrationStatus: guide-reference

  validation:
    endpoint: pass
    render: pass
    modelIdentity: pass
    blockSize: pass
    kvPublishers:
      expected: 8
      healthy: 8
    subscriptions:
      expected: 8
      healthy: 8
    indexAdmissionsObserved: true
    matchedBlocksObserved: true

  arms:
    rr: {...}
    approx: {...}
    precise: {...}

  routingEvidence:
    cachedPromptFraction: {...}
    recomputedPromptTokens: {...}
    warmRouteShare: {...}
    matchedBlocksPerLookup: {...}
    lookupLatency: {...}
    prefixPodMatrix: [...]

  performance:
    byRate: [...]
    maxStableRequestRate: {...}
    peakOutputTokensPerSec: {...}

  overhead:
    schedulerLatency: {...}
    indexLookupLatency: {...}
    renderLatency: {...}

  churn:
    enabled: true
    podRestartRecoveryMs: ...
    replayUsed: true

  validity:
    status: valid
    confidence: high
    warnings: []
```

---

# 68. Suggested task configuration schema

```yaml
task:
  name: H100 Qwen3-32B Precise Routing
  template: precise-prefix-cache-routing
  goal: full-evaluation

  clusterRef: cluster-123

  serving:
    model: Qwen/Qwen3-32B
    runtime: vllm
    replicas: 8
    tensorParallel: 2
    image: guide-default

  routing:
    topology: standalone
    candidate: precise
    comparisons:
      - rr
      - approx

  precise:
    preset: guide-default
    blockSizeTokens: 64
    speculativeIndexing: true
    discoverPods: true
    socketPort: 5556
    replaySocketPort: 5559
    eventConcurrency: 8
    enableIndexMetrics: true
    peakPrefillThroughput:
      source: guide-reference
      value: 15926

  benchmark:
    preset: full-precise-evaluation
    workload: guide_precise-prefix-cache-routing_1
    loadPlan: auto
    churnTest: true
    repeats: 3
    sloProfile: default

  observability:
    eppMetrics: true
    preciseIndexMetrics: true
    modelServerMetrics: true
    resources: true
```

---

# 69. How the backend should derive configs from semantic UI inputs

The UI stores semantic intent, not repository paths.

Example:

```text
User selects:
  accelerator = from Cluster
  runtime = vLLM
  guide = precise-prefix-cache-routing
  model = Qwen3-32B
  topology = Standalone
  precise = enabled

Backend resolves:
  modelserver overlay
  router chart
  guide router values
  monitoring values
  render overlay
  runtime endpoint strategy
  benchmark gateway class
  default block size
  event/replay ports
  default producer/filter/scorer wiring
```

Store both:

```text
semantic task config
+ resolved deployment artifact
```

so the UI stays stable even if repository paths change later.

---

# 70. Calibration workflow integration

`peakPrefillThroughput` should not be treated like a random tuning knob.

## Recommended UI states

### Guide Reference

```text
Calibration
✓ Guide reference available
15,926 tokens/s
Qwen3-32B · H100 · TP2 · chunk 8192
```

### Needs Calibration

```text
Calibration
△ No measured value for this exact serving profile
Current value: proxy 1,970 tokens/s

[Run Calibration]
```

### Measured

```text
Calibration
✓ Measured on current deployment
12,480 tokens/s
Measured 2026-09-06 15:42
```

## Backend calibration inputs

- model,
- accelerator,
- TP,
- chunk/max-batched-token size,
- live endpoint.

## Backend output

```yaml
calibration:
  valueTokensPerSec: 12480
  source: measured
  measuredAt: ...
  model: ...
  accelerator: ...
  tp: ...
  chunkSize: ...
```

Capacity benchmark should save the calibration snapshot it actually used.

---

# 71. Intel XPU-specific product behavior

Because the guide's XPU path may be CI-sized, the product must avoid silently presenting it as a production performance reference.

When Cluster accelerator is Intel XPU:

1. Read the actual model/runtime selected by the user.
2. Ensure router tokenizer/model identity is rewritten to that model.
3. Require or strongly recommend `peakPrefillThroughput` calibration for production-quality evaluation.
4. Keep block-size compatibility validation.
5. Do not compare absolute performance against the 16×H100 upstream numbers as a pass/fail threshold.
6. Use the upstream H100 results only as an example of the mechanism and expected report structure.

UI example:

```text
Intel XPU Profile
✓ Precise routing supported by guide overlay
△ Upstream default is CI-sized; current model differs
△ Prefill calibration required for capacity-grade result

[Run Calibration]
```

---

# 72. Upstream reference result — how to use it in the product

The current upstream vLLM 16×H100 report shows a large RR → Precise benefit under its 150-prefix-group load ladder.

It should be used as:

- a sanity/reference example,
- a report design example,
- a regression signal on matching hardware/software.

It should **not** be used as a universal pass threshold.

Reference behavior from the upstream vLLM report includes approximately:

```text
Peak output throughput
RR       ~6.99k tok/s
Precise  ~14.89k tok/s

TTFT P90 at rate 60
RR       ~135.5 s
Precise  ~0.26 s

ITL P50
Precise is somewhat worse than RR
```

The UI should explicitly teach the trade-off:

> Precise routing can dramatically reduce repeated prefill and TTFT while packing more decode concurrency onto cache-warm pods, which can make ITL worse.

---

# 73. The main report verdict should not be “Cache Hit Rate improved”

A stronger verdict chain is:

```text
1. Exact cache-state tracking is healthy
2. Repeated prefixes are routed to warm holders more often
3. Cached prompt token fraction increases
4. Recomputed prompt tokens decrease
5. Queue growth begins later
6. TTFT tail remains low at higher offered load
7. Maximum stable request rate / throughput increases
8. Routing + render overhead remains small relative to saved prefill
```

This is how the product demonstrates real value rather than dashboard vanity metrics.

---

# 74. Recommended “Why Precise won” causal panel

On Results Overview, automatically build a causal chain with measured deltas:

```text
Precise KV Index
8/8 publishers · lookup P99 1.7 ms
          ↓
Cache-Local Routing
Warm-route share +21 pp vs Approx
          ↓
Prompt Recompute
-34% tokens/request
          ↓
Queue Pressure
P95 queue -41%
          ↓
TTFT P99
-67%
          ↓
Stable Capacity
+28%
```

Every box must be clickable to jump to supporting evidence.

If a link in the causal chain cannot be measured, mark it `Unavailable` rather than inventing a conclusion.

---

# 75. Recommended bottleneck diagnosis tree

```text
Performance gain smaller than expected?
          │
          ├─ Are KV events healthy?
          │     ├─ No → publisher/subscriber/network problem
          │     └─ Yes
          │
          ├─ Are lookups matching blocks?
          │     ├─ No → workload/model/block/hash mismatch
          │     └─ Yes
          │
          ├─ Are requests actually serving cached prompt tokens?
          │     ├─ No → routing/load-gate/cache-churn issue
          │     └─ Yes
          │
          ├─ Did recomputed prompt tokens decrease?
          │     ├─ No → unique suffix dominates / cache benefit small
          │     └─ Yes
          │
          ├─ Is TTFT still high?
          │     ├─ Render high → tokenizer bottleneck
          │     ├─ Queue high → serving saturation
          │     └─ Scheduler high → router overhead
          │
          └─ Is throughput still flat?
                ├─ decode-bound
                ├─ hardware saturated
                └─ workload not prefill-sensitive
```

This makes the UI an analysis tool, not a chart gallery.

---

# 76. What should be visible by default vs behind details

## Default

- experiment arms,
- model/replicas/TP,
- benchmark workload summary,
- Precise health badge,
- Max Stable Rate,
- output throughput,
- TTFT P99,
- cached prompt fraction,
- recompute savings,
- four key charts,
- causal verdict,
- trade-off summary.

## Details

- exact plugin config,
- ZMQ ports,
- replay internals,
- raw index counters,
- pod-by-pod metrics,
- rendered YAML,
- PromQL,
- full rate-stage table,
- logs.

This keeps the page understandable while preserving depth.

---

# 77. Suggested top-level task page layout

```text
┌───────────────────────────────────────────────────────────────┐
│ Qwen3-32B Precise Routing                     Completed       │
│ H100×16 · vLLM · 8 replicas · TP2                            │
│ RR → Approx → Precise                                         │
└───────────────────────────────────────────────────────────────┘

Overview | Deployment | Benchmark | Results | Report

Overview
┌──────────────────────┐  ┌────────────────────────────────────┐
│ Experiment Summary   │  │ Lifecycle                          │
│ RR / Approx / Precise│  │ Config ✓ Deploy ✓ Validate ✓ ... │
└──────────────────────┘  └────────────────────────────────────┘

Headline
Stable Rate +28% vs Approx
TTFT P99 -67%
Recompute -34%
Precise Index Healthy
```

---

# 78. Suggested Results page layout

```text
Results

[Overview] [Routing & Cache] [Performance] [Per-Pod & Resources] [Diagnostics]

Overview
┌───────────────────────────────────────────────────────────────┐
│ Verdict                                                       │
└───────────────────────────────────────────────────────────────┘

[KPI cards]

[Throughput vs Offered Rate]      [TTFT P99 vs Offered Rate]

[Precise Causal Chain]

[Trade-offs]
```

Routing & Cache

```text
[Prefix Group × Pod heatmap]
[Cached Prompt Fraction distribution]
[Recompute Tokens vs Rate]
[Index Activity timeline]
[Affinity vs Load explorer]
```

---

# 79. Minimum viable implementation

If implementation must be phased, do not cut the evidence chain entirely.

## MVP Phase 1

Must include:

- semantic configuration,
- current guide config generation,
- endpoint smoke,
- KV publisher/subscriber validation,
- precise index metrics,
- guide workload,
- RR vs Precise,
- TTFT/throughput,
- cached prompt tokens,
- recompute tokens,
- basic report.

## MVP Phase 2

Add:

- Approx vs Precise controlled arm,
- Prefix Group × Pod heatmap,
- max stable rate,
- per-pod load,
- routing overhead,
- calibration workflow.

## MVP Phase 3

Add:

- churn/restart/replay test,
- trace-level warm-route share,
- automated bottleneck diagnosis,
- stronger report confidence scoring.

The **Approx vs Precise arm should be prioritized early** because it is central to proving the feature's unique value.

---

# 80. Acceptance criteria for the product feature

A completed `Full Precise Evaluation` task is only “High Confidence” if:

```text
[ ] Experiment arms have parity
[ ] Model/tokenizer identity validated
[ ] Block size validated
[ ] All KV-event publishers healthy
[ ] All required subscriptions healthy
[ ] Index admissions observed
[ ] Prefix lookup activity observed
[ ] Shared-prefix reuse opportunity confirmed
[ ] Cached prompt metrics available
[ ] Recompute metric derived
[ ] Load sweep covers meaningful pressure
[ ] Stable-rate rule applied
[ ] Router/index overhead measured or explicitly unavailable
[ ] Report records calibration status
[ ] No critical metric gaps
```

For `Precise Value Isolation`, also require:

```text
[ ] Approx and Precise use identical affinity/load stack
[ ] Only prefix-state producer differs
```

---

# 81. Final product principle

The strongest Precise Prefix Cache Routing story is:

```text
More accurate cache location knowledge
        ↓
Better cache-local routing decisions
        ↓
More cached prompt tokens actually used
        ↓
Less repeated prefill computation
        ↓
Later saturation + lower TTFT tail
        ↓
More useful throughput from the same serving fleet
```

The UI, benchmark design, and report should all be organized around this chain.

If the product only shows `TTFT ↓` and `Throughput ↑`, it demonstrates performance but not **Precise Prefix Cache Routing**.

If it only shows `KV index hits ↑`, it demonstrates mechanism but not business/serving value.

The complete evaluation must connect both.

---

# 82. Source references used for this design

Current llm-d guide and current router behavior should remain the implementation source of truth. Key references reviewed for this README:

- llm-d `guides/precise-prefix-cache-routing/README.md`
- llm-d `guides/precise-prefix-cache-routing/router/precise-prefix-cache-routing.values.yaml`
- llm-d `guides/precise-prefix-cache-routing/modelserver/gpu/vllm/base/patch-vllm.yaml`
- llm-d `guides/precise-prefix-cache-routing/benchmark-results/vllm-qwen3-32b-h100.md`
- llm-d `guides/precise-prefix-cache-routing/benchmark-results/sglang-qwen3-32b-h100.md`
- llm-d `guides/recipes/router/calibration/README.md`
- llm-d-router `docs/metrics.md`
- llm-d-benchmark guide-specific workload profile for `precise-prefix-cache-routing`

Because llm-d is actively evolving, plugin names, metric names, defaults, and guide paths should be resolved from the checked-out `repoRef` at task creation/deployment time rather than permanently hard-coded into the UI.
