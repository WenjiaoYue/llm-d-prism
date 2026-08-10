# Evaluate Runtime Deployment

The default control plane starts without an Evaluate execution runtime. Enable
it only in an approved test cluster by setting
`LLM_D_BENCH_EVALUATE_RUNTIME_ENABLED=true` and supplying every required
non-secret setting from `.deploy_config.example`.

`deploy/evaluate-runtime.example.yaml` is a deployment template, not a
production-ready manifest. It contains no kubeconfig, bearer token, or benchmark
authorization value.

## Required Inputs

- Build a control-plane image containing the sandbox source and an approved,
  absolute `kubectl` binary path.
- Mount fixed Guide manifests read-only through the
  `llm-d-bench-guide-manifests` ConfigMap or an equivalently immutable delivery
  mechanism.
- Mount a read-only JSON Guide registry and set
  `LLM_D_BENCH_GUIDE_REGISTRY_FILE`. Each entry fixes its Guide ID, source ref,
  content hash, manifest path, variant, and newly deployed Service endpoint.
  Use `deploy/evaluate-guide-registry.example.json` as the schema example.
- Set a pinned Guide source ref and verified content hash. Do not use a floating
  branch name.
- Deliver a read-only local `llm-d-benchmark` checkout, including its prepared
  `.venv/bin/llmdbenchmark`, to the control-plane image or immutable volume.
  Configure its absolute root with `LLM_D_BENCH_LLMD_BENCHMARK_ROOT` and pin its
  installed package version with `LLM_D_BENCH_LLMD_BENCHMARK_VERSION`.
  The runtime verifies both before creating any benchmark harness resources.
- Do not set `LLM_D_BENCH_BENCHMARK_ENDPOINT_URL` or
  `LLM_D_BENCH_BENCHMARK_AUTHORIZATION_FILE` in local mode. The control plane
  invokes the pinned upstream CLI in run-only mode against the ready Guide
  endpoint; API callers cannot provide a checkout path, version, CLI flags,
  namespace, endpoint, or harness configuration.

## RBAC Boundary

The example Role grants only readiness reads in the control-plane namespace. It
does not grant permission to create or delete Evaluate namespaces.

Before allowing real Evaluate execution, a platform administrator must provide
a separately reviewed least-privilege policy that permits only the intended
`llm-d-bench-` namespace lifecycle and the Guide resources required by approved
manifests. Namespace creation/deletion is cluster-scoped in many installations;
that permission must be explicitly justified, audited, and limited by admission
policy or a dedicated namespace provisioning controller. Do not replace this
review with a broad `cluster-admin` grant.

## Readiness Before Enabling

1. Verify the rendered manifest is below the configured manifest root and its
   content hash matches the deployed Guide source.
2. Verify the service account has no write permissions outside the approved
   Evaluate namespace policy.
3. Verify the mounted checkout contains `.venv/bin/llmdbenchmark`, its package
  version matches the configured pin, and the checkout is not writable by the
  control-plane process.
4. Verify the service account's allowed namespace resources are sufficient for
  the upstream harness lifecycle, but do not grant permissions outside the
  approved namespace policy.
5. Start with one approved Guide and a non-production test namespace.

## Controlled E2E Evidence

The required test-cluster evidence is one BFF-created Evaluate Run that records
deployment, readiness, benchmark, cleanup, artifact, and command-evidence refs.
Also retain distinct failure-path runs for deploy, readiness, benchmark, and
cleanup. A local fake runtime test does not replace this evidence.

The local adapter invokes `llmdbenchmark run` in run-only mode. Its harness Pod
is an upstream `llm-d-benchmark` resource, not a sandbox-owned in-cluster
benchmark service. Evidence records the pinned version plus a hash of the
redacted command outcome; it does not claim benchmark metrics until the upstream
result artifacts have been parsed and normalized.