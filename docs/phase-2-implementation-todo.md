# Phase 2 Implementation Todo

Status: superseded historical checklist

> 已废止：该清单描述已移除的 Prism-native Evaluate 集成。当前实现只保留
> Configuration -> DeploymentCase -> Guide provider -> READY endpoint 的 Deploy
> 控制面；现行设计见 `configuration-deploy-integration-plan.md`。

This document records the current implementation state and the remaining work
for Prism-native Evaluate integration. It is scoped to `sandbox-llm-d-prism`.
The sandbox implementation and tests must not depend on `third_party`.

## Phase 1 Prerequisite Status

Phase 1 is not fully implemented or accepted against the implementation
playbook. The sandbox contains the unified Run foundation needed by the current
Evaluate prototype, but it must not be represented as a completed Phase 1
release gate.

Completed within the sandbox scope:

- Run and RunCase domain models, state transitions, stable hashes, and
  provenance-oriented snapshots.
- JSON-backed durable RunStore used by the Evaluate execution path.
- Guide x shared Workload expansion with shared workload snapshot hashes.
- Evaluate execution and result persistence through the common worker path.

Remaining Phase 1 acceptance gaps:

- [ ] Extract and verify the legacy cluster, Benchmark, Suite, PD Search, and
  deployment route groups without changing their public contracts.
- [ ] Route new legacy Benchmark, Suite, and PD tasks through the common Run
  factory while maintaining legacy response shapes.
- [ ] Provide the planned production RunStore persistence, expand/migrate/
  contract schema migration, transactional transitions, and concurrency
  protection. The current JSON store is not the planned PostgreSQL or
  SQLAlchemy implementation.
- [ ] Add controlled legacy-plus-Run dual-write, idempotent imports, and
  migration reconciliation for disk, SQLite, and Supabase task records.
- [ ] Complete startup reconciliation for queued, running, and cancelling
  tasks, with an explicit terminal state when safe resumption is impossible.
- [ ] Run and retain evidence for the playbook's legacy compatibility and
  recovery regression suite. The legacy OptimalBench test surface is outside
  the current sandbox-only implementation and verification boundary.
- [ ] Prove that no new feature introduces an independent in-memory task map.

Phase 2 may continue for the currently validated Evaluate prototype, but the
remaining Phase 1 work is a release risk for legacy compatibility, restart
recovery, and production persistence.

## Current Foundation Status

The following status tracks the sandbox implementation boundary. "Completed"
does not claim production cluster or object-storage validation unless that is
explicitly stated.

| Area | Status | Current boundary |
| --- | --- | --- |
| `third_party` isolation | Completed | `src` and `tests/python` are checked so sandbox code and tests do not import vendored OptimalBench paths or packages. |
| Evaluate and suite behavior | Completed in sandbox scope | Contract coverage includes deploy failure, missing endpoint, warmup, partial scenario failure, recovery, exceptional cleanup, and cleanup failure. |
| Deploy executor boundary | Completed in sandbox scope | `DeploymentServiceRunCaseExecutor` is the sole Evaluate execution chain and delegates deployment lifecycle work to `DeploymentService`. |
| Deploy runtime adapter | Completed | Runtime composition creates a registered `GuideCatalog`, `DeploymentService`, and benchmark scenario client; deployment and benchmark artifacts are persisted in `RunResult`. |
| Evaluate worker runtime integration | Completed in test-cluster scope | An injected runtime executes Guide x Workload through API, worker, executor, suite core, adapter, and scenario client, persisting metrics, artifacts, structured evidence, config signatures, and provenance. A missing runtime returns `503 provider_unavailable`. |
| Environment runtime composition | Test-cluster validated | `LLM_D_BENCH_DEPLOY_RUNTIME_ENABLED` plus validated Guide registry, manifest, kubectl, and namespace configuration composes the default ASGI runtime. Disabled or incomplete configuration does not enable cluster operations. |
| Evaluate product API | Partially completed | Preview, shared workload hashes, matrix expansion, case results, partial aggregation, cancel entry point, retry-related routes, and legacy Benchmark/Suite adapter work exist. The remaining contract work is listed below. |
| AIC and PD composition | Partially completed | AIC CLI provider and PD candidate normalization/provenance exist; application composition, fallback, Search worker, neighborhood expansion, Pareto, cancellation, and recovery remain. |
| Guide artifact and pre-approval checks | Partially completed | Server-owned multi-Guide registry, `GuideCatalog`, namespace allowlist, artifact evidence, readiness target, endpoint discovery, and drift checks exist. Production source delivery, prerequisite evidence, and approval gating remain. |
| BRV 0.2 and ResultPublication | Partially completed | Export, publication persistence, trusted service-token submission, mocked handler/feature-flag coverage, and Prism schema/validator/parser consumer compatibility are implemented. Object-storage E2E remains. |
| PostgreSQL RunStore, Workload Catalog, approval-gated deployment, Observe, Simulation/TCO | Not started | These remain future phases or Phase 1 production-persistence work. |

The successful end-to-end orchestration check includes a real Kubernetes
deployment, Service endpoint discovery, cluster-DNS health probe, and namespace
cleanup. It uses test-only Guide manifests and synthetic benchmark metrics; it
is not evidence of real-model performance or object-storage publication.

## Verified Baseline

- Prism React uses the same-repository Node BFF at `/api/control-plane/*`.
- The BFF forwards allowed Evaluate requests to FastAPI and preserves
  `X-Request-ID`.
- Evaluate preview, create, run detail, and result matrix APIs are available.
- A real BFF-to-FastAPI test-cluster E2E created an Evaluate Run, selected an
  approved Guide from the Catalog, executed one RunCase, persisted structured
  metrics/artifact/evidence results, and deleted the isolated namespace.
- The BRV 0.2 exporter output is accepted by Prism's schema, upload validator,
  parser, and normalized entry conversion.

## Priority 0: Real Evaluate Runtime Composition

These items unblock a controlled test-cluster E2E run. The frontend must never
receive Kubernetes credentials or arbitrary command capability.

- [x] Add `build_evaluate_executor_from_environment()` for deployment-time composition.
  - Completed: validated `LLM_D_BENCH_DEPLOY_RUNTIME_ENABLED` configuration
    constructs a fixed `GuideCatalog`, `KubernetesGuideAdapter`, namespace
    factory, benchmark transport, and `DeploymentServiceRunCaseExecutor`.
  - Completed: `create_app()` remains dependency-injected and safe by default;
    disabled configuration creates no runtime, so Evaluate creation continues to
    return `503 evaluate runtime unavailable`.
  - Remaining: production image/manifest delivery, platform ServiceAccount
    configuration, mounted Secret references, and deployment-time readiness
    checks.
- [~] Add a restricted asynchronous Kubernetes command runner.
  - Completed: `RestrictedKubectlRunner` uses argument arrays and accepts only
    the registered adapter's apply, rollout status/undo, and namespaced cleanup
    command shapes under the configured namespace prefix.
  - Completed: each command has a configured hard timeout; timeout failures use
    a stable result and command output redacts common token, password, Secret,
    authorization, and Bearer forms.
  - Completed: command evidence is persisted as a structured, hash-only ref
    through the adapter and suite result path; raw command output is not placed
    in the reference.
  - Completed: actual `kubectl` namespace creation, manifest apply, named
    Deployment readiness, Service discovery, and asynchronous namespace cleanup
    were exercised in `kind-optimalbench`.
  - Remaining: production ServiceAccount authorization verification and audit
    log retention policy.
  - Use argument arrays only; never use `shell=True`.
  - Allowlist the command, namespace prefix, operation, and manifest location.
  - Redact kubeconfig, token, and Secret-derived values in errors and logs.
- [~] Register fixed Guide artifacts.
  - Completed: server-owned multi-Guide registry has fixed Guide IDs, source
    identities, manifest references, explicit readiness Deployment names, and
    endpoint Service metadata. The frontend selects only these Catalog entries.
  - Completed: rendered artifacts retain source ref, Guide content hash,
    manifest checksum, and values checksum; deployment rejects Guide identity,
    source, manifest reference, or manifest-content drift before `kubectl`.
  - Remaining: production immutable artifact delivery, prerequisite evidence,
    and cluster snapshot drift checks.
  - Configure only approved `KubernetesGuideAdapter` instances with fixed
    definitions and manifest references.
  - Reject unknown Guides, missing manifests, and insufficient resources with
    stable error codes.
- [~] Implement a concrete `BenchmarkScenarioClient`.
  - Completed: `HttpBenchmarkScenarioClient` sends normalized benchmark input to
    a fixed, validated HTTP(S) endpoint from deployment configuration.
  - Completed: the client validates a `metrics` object plus optional string
    artifact/evidence references; it can read a complete Authorization header
    only from an optional mounted file.
  - Completed: endpoint discovery follows selected Guide readiness and the
    discovered cluster Service URL is passed to the benchmark transport.
  - Completed: `LocalLlmdBenchmarkScenarioClient` validates the operator-owned
    local checkout and exact package version, then invokes the upstream
    `llmdbenchmark run` CLI in run-only mode against the ready sandbox Guide.
    It uses no in-cluster HTTP responder or benchmark authorization secret;
    callers cannot select a local path, version, command, endpoint, or harness.
  - Remaining: parse upstream result artifacts into normalized metrics and add
    test-cluster validation of the pinned local harness lifecycle.
  - Resolve or receive the ready model endpoint from the adapter execution.
  - Execute the selected benchmark workload and return normalized metrics,
    artifact references, and evidence references.
  - Bound timeout and failures; do not expose deployment credentials to the
    benchmark transport.
- [~] Add deployment configuration and examples.
  - Completed: `.deploy_config.example` documents the disabled-by-default
    runtime, non-secret configuration, timeout settings, and the rule that
    cluster credentials are mounted outside source control.
  - Completed: `deploy/evaluate-runtime.example.yaml` provides a parse-checked
    Kubernetes deployment template with read-only Guide and pinned local
    `llm-d-benchmark` checkout mounts plus minimal same-namespace readiness
    Role/RoleBinding.
  - Completed: `docs/evaluate-runtime-deployment.md` documents required inputs,
    RBAC/namespace constraints, benchmark endpoint contract, readiness checks,
    and required test-cluster E2E evidence.
  - Remaining: platform-approved namespace lifecycle policy, production
    image/manifest delivery, and ServiceAccount deployment validation.
- [x] Run a controlled test-cluster E2E.
  - Verified on `kind-optimalbench` with Run
    `f305c6ba-6537-4c79-a74e-b7c93dd9ab92`.
  - Prism BFF read the approved Catalog and created a Run selecting
    `test-guide-b`; FastAPI created an isolated `llm-d-bench-*` namespace,
    deployed the registered Guide manifest, waited for its registered
    `e2e-guide` Deployment, discovered its `model` Service endpoint, and sent
    that endpoint to an in-cluster HTTP benchmark responder.
  - At the time of this validation, the responder performed a real cluster-DNS
    `/health` probe of the selected Guide Service. The persisted RunCase
    recorded `throughput_rps: 1.0`, `e2e_probe_succeeded: 1.0`, Guide artifact
    evidence, structured command evidence, and benchmark probe evidence.
  - The selected Guide namespace was confirmed deleted; the test responder,
    local BFF/FastAPI processes, and port-forward were removed after validation.
  - The current E2E manifests replace that probe with deterministic
    `/v1/completions` request traffic derived from the shared Workload. A
    controlled `kind-optimalbench` run against `test-guide-b` completed three
    requests and returned $35.92$ RPS, $179.60$ TPS, $3.41$ ms p50 latency,
    completion-request evidence, and `deterministic_test_model` measurement
    kind. The test Guide, responder, Services, ConfigMap, and local
    port-forward were removed after validation. This is not a real-model
    performance result.
  - Real XPU model-serving validation was completed separately in
    `kind-optimalbench` from `llm-d` revision
    `9867e46e56997dd29de383d594d8376d8c5247e9`, using the fixed
    `guides/optimized-baseline/modelserver/xpu/vllm` overlay. Two
    `ghcr.io/llm-d/llm-d-xpu:v0.7.0` vLLM replicas served
    `Qwen/Qwen3-0.6B`; direct in-cluster `/v1/models` and
    `/v1/completions` calls verified genuine model inference.
  - `llmdbenchmark:0.7.0` then ran `inference-perf` with
    `sanity_random.yaml` against a `direct-model` Service selecting only those
    two XPU model Pods. The 30-second, 1-RPS streaming completion workload
    completed 30 of 30 requests with no failures in $28.905$ seconds:
    $1.038$ requests/s, $45.563$ output tokens/s, $443.106$ total tokens/s,
    p50 TTFT $104.463$ ms, p95 TTFT $5.924$ s, p50 request latency $1.617$ s,
    and p95 request latency $7.796$ s. The workload contained 11,491 prompt
    tokens and generated 1,505 output tokens. Model and harness Pods required
    the operator-configured network proxy for Hugging Face access; the
    `llm-d-hf-token` Secret was created only in the isolated E2E namespace and
    was deleted with that namespace after collection.
  - This validates real XPU vLLM model serving and a real benchmark workload,
    not optimized-baseline routing. The standalone Router returned HTTP 504
    for `/v1/*`; the same behavior occurred for an existing reference
    standalone Router in the cluster. Router/EPP end-to-end routing remains
    unvalidated and unresolved.
  - Remaining: test-cluster failure-path automation and a production benchmark
    service with real model workload execution.
  - Re-verified after legacy Benchmark/Suite router retirement with Run
    `e0573cb3-399d-4be1-b777-8470b1d5937b`: the BFF used only
    `/api/v1/evaluate/*` to select `test-guide-b`, execute the synthetic
    cluster-DNS probe, persist artifact and hash-only command evidence, and
    begin asynchronous namespace cleanup. The test responder and all local
    FastAPI/BFF/port-forward processes were removed after validation.

Acceptance: a real BFF -> FastAPI -> deploy -> benchmark -> cleanup run
completes in an approved test cluster, and every cluster mutation is scoped to
the configured namespace policy.

## Real Guide Runtime Plan

The manual XPU validation proved that the existing upstream Guide can serve and
benchmark a real model, but it did not use the sandbox Evaluate runtime or its
`llm-d-bench-*` namespace policy. The next implementation must use the existing
`llm-d` Guide directly from an operator-provided local checkout; it must not
copy, reimplement, or expose an `OptimizedBaselineGuide` inside the sandbox.

- [ ] Add a registered local-Guide source contract.
  - The deployment configuration provides one read-only absolute `llm-d` root,
    an immutable git revision, and a content hash calculated during image or
    artifact publication. It is an operator input, never an Evaluate API field.
  - Each registry entry identifies only a relative Guide/overlay path below
    that root, for example
    `guides/optimized-baseline/modelserver/xpu/vllm`, plus fixed router chart,
    chart version, values path, model identity, readiness targets, and endpoint
    selection. Resolve and verify every path remains below the registered root;
    reject revision or content-hash drift before deployment.
  - Keep the registry Catalog-only: callers choose `guide_id` and structured
    supported workload/configuration values. They cannot supply a repository
    path, git ref, Helm value, image, command, namespace, Secret name, or
    endpoint URL.
- [ ] Implement `OptimizedBaselineGuideAdapter`, not an internal Guide clone.
  - It implements the existing `GuideAdapter` lifecycle and owns one fixed
    adapter definition for the registered upstream local Guide artifact.
  - `render()` creates a hash-only command plan from the pinned registry entry:
    create the worker-provided namespace; install the exact standalone Router
    OCI chart and version with the registered values file; apply the exact XPU
    Kustomize overlay; apply a sandbox-owned fixed direct-model Service; and
    retain source, Guide, values, rendered-manifest, and command-plan hashes in
    `GuideDeploymentArtifact`.
  - `readiness()` waits for the registered XPU vLLM deployment replicas, checks
    the registered direct-model Service endpoint, and verifies `/v1/models`
    returns the registry's model ID through an in-cluster checker. The benchmark
    endpoint is the direct-model Service until Router/EPP `/v1/*` is separately
    proven healthy; an endpoint classification must make this distinction
    explicit in Run evidence.
  - `rollback()` reverses only the registered Helm release when it was created;
    `cleanup()` deletes the single `llm-d-bench-*` namespace, which releases the
    Router, model Pods, direct Service, PVCs, DRA claims, and namespace-local
    credentials together.
- [ ] Extend the restricted runner with registered command plans.
  - Do not broaden `RestrictedKubectlRunner` into a free-form command executor.
    Add a second runner that accepts typed, adapter-generated plans only and
    validates executable, subcommand, exact OCI chart/version, registered
    local paths, Helm release naming, namespace prefix, and allowed arguments.
  - Run `helm` and `kubectl` with argument arrays, hard timeouts, structured
    hash-only evidence, and current Secret/token redaction. Permit no shell,
    arbitrary `--set` values, external URLs, kubeconfig override, or user-owned
    files. The adapter uses `kubectl apply -k` against the registered local
    overlay rather than rendering arbitrary client-provided YAML.
- [ ] Define the namespace credential and network prerequisites outside the API.
  - A platform-owned namespace bootstrap must provide `llm-d-hf-token` in every
    `llm-d-bench-*` namespace before model deployment, preferably through an
    approved secret-sync mechanism. The sandbox reads only readiness state; it
    never reads `$HOME/.cache/huggingface/token`, serializes token bytes, or
    creates Secret literals.
  - Proxy addresses and `NO_PROXY` rules are fixed runtime configuration and
    injected only into the registered model and benchmark harness Pods. Their
    values are redacted in evidence. The adapter fails with a stable prerequisite
    error when the credential or required network policy is unavailable.
- [ ] Validate the controlled real-model path before publication.
  - Add unit tests for registry path/revision/hash validation, command-plan
    rejection, artifact drift, prerequisite failures, direct endpoint choice,
    readiness, rollback, and namespace cleanup.
  - Run one sandbox-created `llm-d-bench-*` XPU E2E with the pinned
    `optimized-baseline` local overlay and `llmdbenchmark` `inference-perf`.
    Persist the real benchmark artifacts/metrics and classify it as
    `real_model_direct_endpoint`.
  - Treat Router/EPP validation as a separate acceptance gate. Do not classify
    any direct-model result as routed optimized-baseline performance until the
    registered Router endpoint passes `/v1/models` and completion traffic in
    the same sandbox-created namespace.
  - Verified sandbox-controlled XPU E2E on `kind-optimalbench` with Run
    `2fcfadfc-2219-470a-8c03-3db2ad4d71f2`, attempt 6. The server Catalog exposed
    only `optimized-baseline-xpu-e2e`, pinned to local `llm-d` revision
    `9867e46e56997dd29de383d594d8376d8c5247e9` and Guide content hash
    `1f4a9f4c2c02a35c5acae40c03a702c04b1b9642da28fa5f05ae0b3e73787527`.
  - The Evaluate worker created `llm-d-bench-real-xpu-e2e`, deployed the fixed
    Router chart and local XPU Kustomize overlay, injected only registry-owned
    proxy variables, waited for two real `Qwen/Qwen3-0.6B` XPU vLLM replicas,
    and benchmarked the sandbox-owned `direct-model` Service. The three real
    completion requests persisted as `real_model_direct_endpoint`: $0.2333$
    requests/s, $3.7334$ output tokens/s, and $531.10$ ms p50 latency. It then
    removed the namespace and its DRA ResourceClaims.
  - The namespace-local `llm-d-hf-token` was platform-prebootstrapped for this
    one E2E namespace; sandbox code neither read nor serialized its value.
    Earlier retries exposed and fixed typed Helm command comparison, readiness
    timeout alignment, benchmark-transport lifetime, and real-model completion
    timeout boundaries. These failures are retained in RunCase retry lineage;
    they are not model-performance measurements.

## Next Execution Queue

The test-cluster runtime gate is complete. The next implementation work should
preserve the now-verified execution path while making the Run contract safe for
real multi-case and restart-prone use.

1. **Phase 2.2: failed-case retry and restart reconciliation.** Implement only
  failed-child retries with immutable parent snapshots and incremented
  attempts; then reconcile queued/running Runs after restart into resumed or
  terminal states with explicit cleanup evidence. This closes the largest
  correctness gap exposed by an asynchronous worker and JSON-backed store.
2. **Phase 2.2: multi-Guide x shared-Workload execution contract.** Extend API,
  worker, and UI coverage to submit two approved Guides and multiple shared
  Workloads, prove deterministic $Guide \times Workload$ expansion, partial
  aggregation, and per-case artifact/evidence isolation.
3. **Production persistence prerequisite.** Define and implement the
  PostgreSQL RunStore migration/transaction boundary before relying on retries
  or reconciliation beyond test scope. Keep the JSON RunStore only as the
  sandbox/test implementation.
4. **Phase 2.1 shell hardening.** Add URL context preservation, explicit
  Optimization feature-flag behavior, route loading/error/permission
  boundaries, and desktop/mobile browser validation. This can proceed in
  parallel with persistence design because it does not alter execution state.
5. **Production runtime gate.** Before any non-test cluster mutation, add
  approval-gated deployment authorization, platform-issued ServiceAccount RBAC
  validation, immutable Guide and local benchmark artifact delivery, and
  normalized upstream harness result parsing. Do not promote the test-only E2E
  responder or synthetic metrics.

The next code change should start with item 1: define the retry request and
response contract, add RunCase lineage tests, then implement the worker/store
transition as one small vertical slice.

## Phase 2.1: Prism Shell Completion

- [x] Add global URL context preservation for `cluster`, `model`, `deployment`,
  time range, and timezone.
  - Navigation keeps existing query parameters, including `view`, `workload`,
    existing filters, and shared deep-link context; browser history restores
    the resolved view and submit intent.
  - Legacy `benchmark-comparison` and `manage-benchmarks` aliases remain
    supported.
- [x] Formalize the Optimization feature flag.
  - `VITE_OPTIMIZATION_NAV` remains off by default and controls only whether
    the new Optimization navigation group is shown.
  - Existing Optimization deep links continue to render when the navigation is
    hidden, preserving shared URLs.
- [x] Add route-level loading, error, and permission boundaries for Optimization
  routes.
  - Every rendered view is isolated by a reset-on-navigation error boundary;
    Evaluate exposes inline request errors and disabled action states.
  - Optimization routes show an access-loading state while GitHub session
    verification is pending. Where OAuth is configured, only `user` and `admin`
    permissions are allowed; unconfigured deployments remain available for
    local and sandbox use.
- [ ] Add view, alias, and query-preservation regression coverage.
- [x] Run desktop and mobile shell validation at `1440x900` and `390x844`.
  - With `VITE_OPTIMIZATION_NAV=true`, the Evaluate deep link rendered at both
    viewports without horizontal overflow; Home-to-Evaluate navigation retained
    `cluster`, `model`, `deployment`, time range, and timezone query context.
  - The local UI validation did not start an authenticated control plane or
    configured GCS backend, so related $401$/$500$ requests were handled by the
    page error/loading states rather than treated as successful backend checks.

Acceptance: legacy Prism navigation and deep links remain intact; the new
Optimization group is feature-gated and URL state is stable across refreshes.

## Phase 2.2: Evaluate Service Completion

- [x] Complete failed RunCase child retry API and worker support.
  - `POST /api/v1/evaluate/runs/{run_id}/cases/{case_id}:retry` accepts only
    the latest failed attempt in a lineage.
  - Retry retains the original Case as immutable history, reuses its immutable
    snapshots and input hash, creates attempt $n + 1$, requeues the Run, and
    executes only the new queued attempt.
  - Result projection selects the latest attempt per root Case; focused API and
    worker tests cover successful retry, matrix replacement, and stable `409`
    rejection of successful Cases.
- [x] Define supported cancellation behavior for queued and active Runs.
  - `queued` Runs transition to `cancelled`; active `running` and `cancelling`
    Runs return `409 cancellation_not_supported` until execution ports provide
    safe interruption and cleanup semantics.
  - Missing Runs return `404 run_not_found`; terminal Runs return
    `409 invalid_state_transition`.
- [x] Add queued/running Run restart reconciliation in the sandbox runtime.
  - Application lifespan reconciliation retains `queued` Runs and schedules
    them through the available Evaluate worker after restart.
  - `running` and `cancelling` Runs transition to terminal `failed` because
    their active deployment and cleanup state cannot be proven recoverable;
    each unfinished RunCase receives stable `recovery_failed` evidence.
  - The JSON RunStore remains a sandbox boundary. Production persistence must
    provide transactional locking and a runtime-specific recovery contract
    before claiming recovery of in-flight cluster work.
- [x] Retire legacy Benchmark and Suite task routers.
  - The app no longer registers `/api/v1/benchmarks/tasks`,
    `/api/v1/suites/tasks`, or deprecated `/api/benchmark/*` task endpoints;
    focused tests assert each is unavailable.
  - New Benchmark and Suite evaluation creation uses only
    `/api/v1/evaluate/runs`; PD Search's separate migration helper remains
    outside this retirement scope.
- [x] Expand execution coverage and UI contract for multiple Guides and shared
  Workloads.
  - The Evaluate workspace submits multiple approved Guides and shared
    Workloads, previews their `guides * workloads` RunCase count, and renders
    the API's flat per-Case matrix with attempt, artifact, and evidence counts.
  - A $2 \times 2$ worker/API contract verifies shared workload snapshot hashes,
    isolated result artifact/evidence references, partial aggregation, and the
    failed cell projection.
  - The repository has no frontend component-test harness; `npm run type-check`
    and production build validate the current UI integration. Browser coverage
    remains part of the Phase 2.1 shell-validation work.
- [ ] Enrich preview and result contracts with explicit Guide compatibility,
  budget warnings, duration estimates, and comparison-ready aggregate payloads.
- [~] Define formal Problem Details, idempotency, and request-size/enum/unit
  validation for Evaluate write operations.
  - Completed: Evaluate creation accepts `Idempotency-Key`; replaying the same
    payload returns the original Run and reusing the key for another payload
    returns `409 idempotency_conflict`.
  - Remaining: request-size limits and catalog-backed enum/unit validation.
- [ ] Add test-cluster failure-path coverage for deployment, readiness,
  benchmark, and cleanup.

Acceptance: all new Evaluate paths use one execution core; RunCase states,
results, retry lineage, and matrix grouping remain deterministic.

## Phase 2.3: Prism Publication Completion

Completed:

- [x] BRV 0.2 exporter and publication persistence.
- [x] Trusted service-token submission path.
- [x] Exporter compatibility check against Prism schema, validator, parser, and
  normalized chart entry conversion.

Remaining:

- [x] Add isolated Node submit-handler tests with storage and processing mocks.
  - Cover service-token authentication, validation failures, server-rewritten
    run IDs, and error mapping.
- [ ] Add object-storage-backed E2E in a test bucket.
  - Submit through `POST /api/results`.
  - Confirm `GET /api/results/:runId` retrieves the persisted result.
  - Confirm the Prism server run ID is persisted in `ResultPublication`.
  - Blocked pending an explicitly approved disposable test bucket, credentials,
    and cleanup authorization. No bucket, GCP project, ADC path, or service
    token is configured in the current environment.
- [x] Add a `prism_result_publication` feature flag across UI and control plane.
  - `VITE_PRISM_RESULT_PUBLICATION_ENABLED=true` enables publication controls in
    the Vite build; `PRISM_RESULT_PUBLICATION_ENABLED=true` permits the three
    publication endpoints through the BFF. Deployments must set both.
  - Pure BFF tests verify publication paths are rejected when disabled while
    normal Evaluate run, results, cancel, and retry paths remain available.
- [x] Add redaction regression coverage for tokens and sensitive remote error
  payload fields.
  - Prism HTTP error bodies are truncated and redact Bearer credentials plus
    token, password, secret, and authorization values before publication
    failure details are persisted or returned.

## AIC, PD, and Guide Deployment Foundations

These items are not part of the current Evaluate UI delivery, but they depend
on the same Run/runtime foundation and should remain visible in the integrated
backlog.

- [ ] Compose the AIC CLI provider through explicit application environment and
  runtime configuration.
- [ ] Implement declared AIC fallback modes, Search worker lifecycle,
  neighborhood expansion, Pareto ranking, cancellation, and restart recovery.
- [ ] Complete immutable Guide deployment artifacts with fixed source
  references, variants, rendered inputs, prerequisite evidence, and stable
  hashes.
- [ ] Validate Guide source, variant, prerequisite, artifact, and cluster
  snapshot drift before deployment.
- [ ] Add Approval-gated deployment authorization before connecting any real
  cluster mutation path.

Acceptance: a successful Evaluate payload is accepted and stored by Prism,
with the server-generated run ID available for later Result Store and Browser
deep links.

## Phase 2.4: Evaluate UI

- [x] Build a shared Workload-first creator supporting one or more Guides.
- [x] Support add, duplicate, remove, and template/profile selection for shared
  Workloads while requiring at least one Guide and one Workload.
  - Server-owned templates provide interactive and batch profiles; the creator
    applies a selected profile as an additional shared Workload.
- [x] Display the Guide x Workload compatibility matrix, total RunCase count,
  duration estimate, resource model, and budget warnings before creation.
- [x] Add unified Run list and details: overview, matrix, Guide comparison,
  workload breakdown, metrics, configuration, and artifacts.
  - Completed: Run list, persisted matrix, status, throughput, evidence count,
    failure code, Guide comparison, Workload breakdown, and per-Case Result
    detail. Result detail shows immutable workload/SLA/deployment snapshots and
    hashes, timestamps, metrics, artifact/evidence references, failure details,
    and retry lineage.
- [x] Add cancel and failed-RunCase retry with explicit single-Case scope.
  - The detail view offers cancellation only for queued Runs and retries one
    failed Case using the existing immutable retry lineage endpoint.
- [~] Validate default, multi-Guide, multi-Workload, incompatible, partial,
  error, and mobile workflows.
  - Completed: API contracts cover template profiles, preview compatibility,
    partial results, aggregates, retry, and the existing multi-Guide/shared-
    Workload matrix behavior. Desktop/mobile browser shell validation is
    recorded in Phase 2.1.
  - Remaining: a frontend component-test harness or authenticated browser E2E
    to exercise all creator interactions against a running control plane.

## Phase 2.5: Result Store and Benchmark Browser

- [ ] Extend existing Result Store records with OptimalBench source, suite,
  Guide, shared Workload, and publication-state metadata.
- [ ] Extend the existing Browser with Guide/Workload filtering and comparison
  using Prism's existing BRV parser and normalization path.
- [ ] Create Result Store and Browser deep links from Prism server run IDs.
- [ ] Add share-link hydration, partial-result, empty/error, long-list, and
  mobile validation.

## Phase 2.6: Workload Catalog

- [x] Implement a versioned server-owned Workload Catalog adapter.
  - `GET /api/v1/workloads` lists registered definitions and
    `GET /api/v1/workloads/{id}/versions/{version}` resolves a defensive
    snapshot. Missing workload IDs and versions return stable
    `404 workload_not_found` Problem Details.
- [x] Add standard `v1` fixtures for interactive, batch, long-context, burst,
  long-output, multi-turn, prefill-heavy, and decode-heavy workloads.
- [x] Add Catalog-to-Evaluate deep links and immutable RunCase snapshots.
  - Evaluate loads profile definitions from the Catalog; a
    `?view=optimization-evaluate&workload={id}` URL selects the registered
    `v1` profile. Evaluate preview/create resolves `{catalog_id, workload_id,
    version}` server-side, persists the resolved snapshot and hash, and omits
    the reference-only `catalog_id` from the immutable Run input.
- [x] Add Result-to-Catalog links with stable missing ID/version errors.
  - RunCase detail links its persisted workload ID into the Catalog; its API
    retains stable missing ID/version errors for lookup.
- [x] Preserve workload query and iframe/postMessage contracts with origin
  validation.
  - Navigation keeps workload selection unless an explicit Catalog link changes
    it. The embedded Catalog accepts `workload-catalog-navigate` only from its
    configured iframe origin.

## Recommended Execution Order

1. Complete Priority 0 runtime composition and controlled test-cluster E2E.
2. Close Phase 2.1 URL context, boundaries, and shell validation.
3. Close Phase 2.2 retry, restart reconciliation, and multi-case execution.
4. Close Phase 2.3 submit-handler tests and storage-backed E2E.
5. Implement Phase 2.4 Evaluate UI.
6. Implement Phase 2.5 Result Store and Browser integration.
7. Implement Phase 2.6 Workload Catalog integration.

## Current Validation Commands

```bash
cd /root/wenxin/sandbox-llm-d-prism
/root/wenxin/llm-d-benchmark/.venv/bin/python -m pytest -q tests/python
npm run type-check
npm run build
```

For a test-cluster E2E, use a separately provisioned environment with approved
RBAC and secret references. Do not run cluster-mutating validation against an
unidentified or production cluster.