import asyncio
from pathlib import Path

from llm_d_bench.deploy.providers.guide_adapter import GuideDefinition
from llm_d_bench.deploy.providers.kubernetes import KubernetesExecutionPolicy, KubernetesGuideAdapter


def _adapter(tmp_path: Path, calls: list[list[str]]) -> KubernetesGuideAdapter:
    manifest = tmp_path / "guide.yaml"
    manifest.write_text("apiVersion: v1\nkind: ConfigMap\n", encoding="ascii")

    async def runner(command: list[str]):
        calls.append(command)
        if command[1:3] == ["get", "service"]:
            return 0, "10.96.0.10", ""
        return 0, "ok", ""

    return KubernetesGuideAdapter(
        GuideDefinition(
            "pd-disaggregation",
            "llm-d@abc",
            "guide-hash",
            "verified-core",
            capabilities={"endpoint_service_name": "model", "endpoint_service_port": 8000},
        ),
        manifest,
        runner,
        policy=KubernetesExecutionPolicy(readiness_deployment_name="model"),
    )


def test_kubernetes_guide_adapter_uses_structured_allowlisted_lifecycle_commands(tmp_path: Path) -> None:
    calls: list[list[str]] = []
    adapter = _adapter(tmp_path, calls)
    definition = adapter.discover()

    assert adapter.validate_inputs(definition, {"accelerators": 2}, {"required_accelerators": 2}).accepted
    artifact = asyncio.run(adapter.render(definition, {"model": "qwen"}))
    execution = asyncio.run(adapter.deploy(artifact, {"namespace": "llm-d-bench-run-a"}))
    readiness = asyncio.run(adapter.readiness(execution))
    rollback = asyncio.run(adapter.rollback(execution, artifact))
    cleanup = asyncio.run(adapter.cleanup(execution, artifact))

    assert artifact.manifest_ref == str(tmp_path / "guide.yaml")
    assert artifact.source_ref == "llm-d@abc"
    assert artifact.guide_content_hash == "guide-hash"
    assert artifact.manifest_checksum
    assert artifact.values_checksum
    assert execution["endpoint_url"] == "http://model.llm-d-bench-run-a.svc:8000"
    assert readiness.accepted
    assert rollback["rolled_back"]
    assert cleanup["cleaned_up"]
    assert calls == [
        ["kubectl", "create", "namespace", "llm-d-bench-run-a"],
        ["kubectl", "apply", "--namespace", "llm-d-bench-run-a", "--filename", str(tmp_path / "guide.yaml")],
        [
            "kubectl",
            "rollout",
            "status",
            "deployment/model",
            "--namespace",
            "llm-d-bench-run-a",
            "--timeout=300s",
        ],
        [
            "kubectl",
            "get",
            "service",
            "model",
            "--namespace",
            "llm-d-bench-run-a",
            "--output",
            "jsonpath={.spec.clusterIP}",
        ],
        ["kubectl", "rollout", "undo", "deployment/model", "--namespace", "llm-d-bench-run-a"],
        ["kubectl", "delete", "namespace", "llm-d-bench-run-a", "--wait=false"],
    ]


def test_kubernetes_guide_adapter_rejects_unsafe_namespace_and_missing_manifest(tmp_path: Path) -> None:
    calls: list[list[str]] = []
    adapter = _adapter(tmp_path, calls)
    definition = adapter.discover()

    try:
        asyncio.run(
            adapter.deploy(
                asyncio.run(adapter.render(definition, {})),
                {"namespace": "kube-system"},
            )
        )
    except ValueError as error:
        assert "allowlist" in str(error)
    else:
        raise AssertionError("unsafe namespace should be rejected")

    missing = KubernetesGuideAdapter(
        definition,
        tmp_path / "missing.yaml",
        adapter._command_runner,
    )
    assert missing.validate_inputs(definition, {}, {}).reasons == ["guide_manifest_missing"]


def test_kubernetes_guide_adapter_rejects_manifest_drift_before_deployment(tmp_path: Path) -> None:
    calls: list[list[str]] = []
    adapter = _adapter(tmp_path, calls)
    artifact = asyncio.run(adapter.render(adapter.discover(), {}))
    (tmp_path / "guide.yaml").write_text("apiVersion: v1\nkind: Secret\n", encoding="ascii")

    try:
        asyncio.run(adapter.deploy(artifact, {"namespace": "llm-d-bench-run-a"}))
    except ValueError as error:
        assert "content drift" in str(error)
    else:
        raise AssertionError("manifest drift should reject deployment")
    assert calls == []
