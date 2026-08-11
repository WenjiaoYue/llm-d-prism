"""Compatibility conversion from existing Evaluate models to deploy contracts."""

from __future__ import annotations

import json

from llm_d_bench.core.run_models import Run, RunCase, RunGuide, stable_hash
from llm_d_bench.deploy.contracts import (
    ConfigurationArtifact,
    DeploymentCreateRequest,
    VersionedPayload,
)


def deployment_create_request_from_run_case(
    run: Run,
    guide: RunGuide,
    case: RunCase,
) -> DeploymentCreateRequest:
    """Convert current Evaluate data into an artifact-only deploy command."""
    if guide.id != case.guide_id:
        raise ValueError("run case does not belong to the supplied guide")
    if run.id != case.run_id:
        raise ValueError("run case does not belong to the supplied run")

    configuration_content = json.dumps(
        guide.deployment_config,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    configuration_checksum = f"sha256:{stable_hash(guide.deployment_config)}"
    artifact = ConfigurationArtifact(
        schema_version="evaluate-deployment-config.v1",
        kind="guide-deployment-config",
        provider_ref=guide.guide_ref,
        media_type="application/json",
        checksum=configuration_checksum,
        content=configuration_content,
    )
    return DeploymentCreateRequest(
        input_schema_version="evaluate-deployment-create-request.v1",
        configuration_artifacts=[artifact],
        deployment_policy=VersionedPayload(
            schema_version="evaluate-deployment-policy.v1",
            value={"cluster_id": run.cluster_id},
        ),
        provenance={
            **run.provenance,
            "evaluate_run_id": run.id,
            "run_case_id": case.id,
            "guide_id": guide.id,
            "guide_variant": guide.guide_variant,
            "model_id": guide.model_id,
            "case_input_hash": case.input_hash,
        },
    )