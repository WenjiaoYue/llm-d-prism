import asyncio
from pathlib import Path

from llm_d_bench.services.guide_adapter import GuideDefinition
from llm_d_bench.services.optimized_baseline_guide_adapter import (
    OptimizedBaselineGuideAdapter,
    OptimizedBaselineGuidePolicy,
)


def _adapter(tmp_path: Path, calls: list[list[str]]) -> OptimizedBaselineGuideAdapter:
    guide_root = tmp_path / "llm-d"
    overlay = guide_root / "guides" / "optimized-baseline" / "modelserver" / "xpu" / "vllm"
    overlay.mkdir(parents=True)
    (overlay / "kustomization.yaml").write_text("resources: []\n", encoding="ascii")
    (overlay / "patch-vllm.yaml").write_text(
        "\n".join(
            (
                "spec:",
                "  replicas: 1",
                "  template:",
                "    spec:",
                "      containers:",
                "        - name: modelserver",
                "          args:",
                "            - |",
                "              exec vllm serve \\",
                "                --model=Qwen/Qwen3-0.6B \\",
                "                --tensor-parallel-size=1 \\",
                "                --port=8000",
                "",
            )
        ),
        encoding="ascii",
    )
    (overlay / "resource-claim-template.yaml").write_text(
        "spec:\n  spec:\n    devices:\n      requests:\n        - exactly:\n            count: 1\n",
        encoding="ascii",
    )
    router_values = guide_root / "guides" / "optimized-baseline" / "router" / "values.yaml"
    router_values.parent.mkdir(parents=True)
    router_values.write_text("router: {}\n", encoding="ascii")
    direct_service = tmp_path / "direct-service.yaml"
    direct_service.write_text("apiVersion: v1\nkind: Service\n", encoding="ascii")
    harness_model_pvc = tmp_path / "harness-model-pvc.yaml"
    harness_model_pvc.write_text("apiVersion: v1\nkind: PersistentVolumeClaim\n", encoding="ascii")

    async def runner(command: list[str]) -> tuple[int, str, str]:
        calls.append(command)
        return 0, "ok", ""

    return OptimizedBaselineGuideAdapter(
        GuideDefinition("optimized-baseline", "llm-d@abc", "guide-hash", "supported-core"),
        runner,
        policy=OptimizedBaselineGuidePolicy(
            namespace_prefix="llm-d-bench-",
            guide_root=guide_root,
            overlay_path=overlay,
            router_values_path=router_values,
            direct_service_path=direct_service,
            harness_model_pvc_path=harness_model_pvc,
            router_chart="oci://registry.example/router",
            router_chart_version="v1.0.0",
            router_release_name="optimized-baseline-router",
            model_deployment_name="optimized-baseline-xpu-vllm-decode",
            direct_service_name="direct-model",
            model_id="Qwen/Qwen3-0.6B",
            supported_model_ids=("Qwen/Qwen3-0.6B", "Qwen/Qwen3-4B"),
            rendered_overlay_root=tmp_path / "rendered",
        ),
    )


def test_adapter_runs_only_registered_guide_lifecycle(tmp_path: Path) -> None:
    calls: list[list[str]] = []
    adapter = _adapter(tmp_path, calls)
    definition = adapter.discover()

    artifact = asyncio.run(
        adapter.render(
            definition,
            {
                "replicas": 2,
                "tensor_parallel_size": 2,
                "accelerator_count": 2,
                "max_num_seqs": 512,
                "max_model_len": 16384,
                "model_id": "Qwen/Qwen3-4B",
            },
        )
    )
    execution = asyncio.run(adapter.deploy(artifact, {"namespace": "llm-d-bench-real-guide"}))
    readiness = asyncio.run(adapter.readiness(execution))
    cleanup = asyncio.run(adapter.cleanup(execution, artifact))

    assert readiness.accepted
    assert execution["endpoint_url"] == "http://direct-model.llm-d-bench-real-guide.svc:8000"
    assert execution["endpoint_classification"] == "real_model_direct_endpoint"
    assert cleanup["cleaned_up"]
    rendered = Path(artifact.manifest_ref or "")
    assert "replicas: 2" in (rendered / "patch-vllm.yaml").read_text(encoding="utf-8")
    assert "--tensor-parallel-size=2" in (rendered / "patch-vllm.yaml").read_text(encoding="utf-8")
    assert "--model=Qwen/Qwen3-4B" in (rendered / "patch-vllm.yaml").read_text(encoding="utf-8")
    assert "--max-num-seqs=512" in (rendered / "patch-vllm.yaml").read_text(encoding="utf-8")
    assert "\n+                --" not in (rendered / "patch-vllm.yaml").read_text(encoding="utf-8")
    assert "count: 2" in (rendered / "resource-claim-template.yaml").read_text(encoding="utf-8")
    assert calls == [
        ["kubectl", "create", "namespace", "llm-d-bench-real-guide"],
        [
            "helm",
            "upgrade",
            "--install",
            "optimized-baseline-router",
            "oci://registry.example/router",
            "--namespace",
            "llm-d-bench-real-guide",
            "--version",
            "v1.0.0",
            "--values",
            str(tmp_path / "llm-d/guides/optimized-baseline/router/values.yaml"),
        ],
        [
            "kubectl",
            "apply",
            "--namespace",
            "llm-d-bench-real-guide",
            "--kustomize",
            str(rendered),
        ],
        [
            "kubectl",
            "apply",
            "--namespace",
            "llm-d-bench-real-guide",
            "--filename",
            str(tmp_path / "harness-model-pvc.yaml"),
        ],
        [
            "kubectl",
            "apply",
            "--namespace",
            "llm-d-bench-real-guide",
            "--filename",
            str(tmp_path / "direct-service.yaml"),
        ],
        [
            "kubectl",
            "rollout",
            "status",
            "deployment/optimized-baseline-xpu-vllm-decode",
            "--namespace",
            "llm-d-bench-real-guide",
            "--timeout=900s",
        ],
        ["kubectl", "delete", "namespace", "llm-d-bench-real-guide", "--wait=false"],
    ]


def test_adapter_rejects_an_unapproved_namespace(tmp_path: Path) -> None:
    adapter = _adapter(tmp_path, [])
    artifact = asyncio.run(adapter.render(adapter.discover(), {}))

    try:
        asyncio.run(adapter.deploy(artifact, {"namespace": "default"}))
    except ValueError as error:
        assert "allowlist" in str(error)
    else:
        raise AssertionError("unsafe namespace should be rejected")


def test_adapter_rejects_a_model_outside_the_registered_allowlist(tmp_path: Path) -> None:
    adapter = _adapter(tmp_path, [])
    validation = adapter.validate_inputs(
        adapter.discover(),
        {},
        {"model_id": "Qwen/Qwen3-14B"},
    )

    assert not validation.accepted
    assert validation.reasons == ["unsupported_model_mapping"]


def test_adapter_provisions_model_secret_after_creating_namespace(tmp_path: Path) -> None:
    calls: list[list[str]] = []
    adapter = _adapter(tmp_path, calls)
    token_file = tmp_path / "token"
    token_file.write_text("test-token", encoding="ascii")
    adapter._policy = adapter._policy.__class__(
        **{**adapter._policy.__dict__, "model_token_file": token_file}
    )

    async def create_model_secret(namespace: str, source: Path) -> None:
        calls.append(["create-model-secret", namespace, str(source)])

    adapter._command_runner.create_model_secret = create_model_secret
    artifact = asyncio.run(adapter.render(adapter.discover(), {}))

    asyncio.run(adapter.deploy(artifact, {"namespace": "llm-d-bench-real-guide"}))

    assert calls[0] == ["kubectl", "create", "namespace", "llm-d-bench-real-guide"]
    assert calls[1] == ["create-model-secret", "llm-d-bench-real-guide", str(token_file)]
