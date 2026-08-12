from datetime import datetime, timezone

from llm_d_bench.deploy.contracts import ConfigurationArtifact, DeploymentCreateRequest
from llm_d_bench.deploy.runtime import composition


def _request(guide_id: str) -> DeploymentCreateRequest:
    return DeploymentCreateRequest(
        configuration_artifacts=[
            ConfigurationArtifact(
                schema_version="configuration.v1",
                kind="guide-helm-values",
                provider_ref=guide_id,
                checksum="sha256:test",
                content="{}",
            )
        ],
        provenance={"guide_id": guide_id},
    )


def test_namespace_factory_uses_guide_and_utc_timestamp(monkeypatch) -> None:
    moment = datetime(2026, 8, 12, 9, 10, 11, 123456, tzinfo=timezone.utc)

    class _Clock:
        @staticmethod
        def now(timezone_value):
            assert timezone_value is timezone.utc
            return moment

    monkeypatch.setattr(composition, "datetime", _Clock)

    namespace = composition.build_namespace_factory("llm-d-bench-")(_request("optimized-baseline-xpu-e2e"))

    assert namespace == "llm-d-bench-optimized-baseline-xpu-e2e-20260812091011123456"
    assert len(namespace) <= 63


def test_namespace_factory_normalizes_and_truncates_long_guide_ids(monkeypatch) -> None:
    class _Clock:
        @staticmethod
        def now(timezone_value):
            return datetime(2026, 8, 12, 9, 10, 11, tzinfo=timezone.utc)

    monkeypatch.setattr(composition, "datetime", _Clock)

    namespace = composition.build_namespace_factory("llm-d-bench-")(
        _request("A_Very_Long_Guide_Name_That_Exceeds_The_Kubernetes_Namespace_Limit")
    )

    assert namespace.startswith("llm-d-bench-a-very-long-guide-name-that-ex-")
    assert namespace.endswith("-20260812091011000000")
    assert len(namespace) == 63