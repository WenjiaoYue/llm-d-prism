from fastapi.testclient import TestClient

from llm_d_bench.api import create_app
from llm_d_bench.services.guide_adapter import GuideDefinition, ValidationResult
from llm_d_bench.services.guide_catalog import GuideCatalog


class FakeGuideAdapter:
    def discover(self):
        return GuideDefinition(
            guide_id="pd-disaggregation",
            source_ref="llm-d@abc123",
            content_hash="guide-hash",
            maturity="verified-core",
            capabilities={"topology": "pd_disaggregated"},
            prerequisites=["gateway-api"],
        )

    def validate_inputs(self, definition, cluster_snapshot, overrides):
        if cluster_snapshot.get("accelerators", 0) < overrides.get("required_accelerators", 1):
            return ValidationResult(accepted=False, reasons=["insufficient_accelerators"])
        return ValidationResult(accepted=True)


def test_guide_catalog_exposes_registered_definition_and_validation() -> None:
    client = TestClient(create_app(guide_catalog=GuideCatalog([FakeGuideAdapter()])))

    listed = client.get("/api/v1/deployments/guides")
    rejected = client.post(
        "/api/v1/deployments/guides/pd-disaggregation:validate",
        json={"cluster_snapshot": {"accelerators": 1}, "overrides": {"required_accelerators": 2}},
    )
    unsupported = client.post("/api/v1/deployments/guides/unknown:validate", json={})

    assert listed.status_code == 200
    assert listed.json()["items"] == [{
        "guide_id": "pd-disaggregation", "source_ref": "llm-d@abc123", "content_hash": "guide-hash",
        "maturity": "verified-core", "capabilities": {"topology": "pd_disaggregated"},
        "prerequisites": ["gateway-api"],
    }]
    assert rejected.json() == {
        "guide_id": "pd-disaggregation", "accepted": False, "reasons": ["insufficient_accelerators"],
    }
    assert unsupported.json() == {
        "guide_id": "unknown", "accepted": False, "reasons": ["unsupported_guide_mapping"],
    }