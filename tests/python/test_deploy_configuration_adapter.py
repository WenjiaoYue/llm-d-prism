import pytest

from llm_d_bench.deploy import DeployableConfiguration
from llm_d_bench.deploy.configuration_adapter import DeploymentConfigurationPlanner, configuration_checksum


def _configuration(**overrides: object) -> DeployableConfiguration:
    content = {
        "model": {"name": "meta-llama/Llama-3.1-70B-Instruct"},
        "prefill": {"replicaCount": 1, "tensorParallelSize": 4},
        "decode": {"replicaCount": 2, "tensorParallelSize": 2},
    }
    values = {
        "type": "pd",
        "format": "helm",
        "content": content,
        "checksum": configuration_checksum(content),
    }
    values.update(overrides)
    return DeployableConfiguration(**values)


def test_guide_helm_configuration_generates_one_complete_deployment_case() -> None:
    cases = DeploymentConfigurationPlanner().plan([_configuration()], run_id="run-1", provenance={"source": "test"})

    assert len(cases) == 1
    case = cases[0]
    assert case.component == "pd"
    assert case.ordinal == 0
    assert case.depends_on == []
    assert case.provider_ref == "pd"
    assert case.create_request.configuration_artifacts[0].content == (
        '{"decode":{"replicaCount":2,"tensorParallelSize":2},'
        '"model":{"name":"meta-llama/Llama-3.1-70B-Instruct"},'
        '"prefill":{"replicaCount":1,"tensorParallelSize":4}}'
    )
    assert case.create_request.provenance["source"] == "test"
    assert case.create_request.deployment_policy.value == {
        "guide_name": "pd",
        "format": "helm",
        "deployment_name": "meta-llama/Llama-3.1-70B-Instruct",
    }


def test_configuration_planner_rejects_tampered_or_unsupported_input() -> None:
    with pytest.raises(ValueError, match="checksum"):
        DeploymentConfigurationPlanner().plan([_configuration(checksum="sha256:tampered")], run_id="run-1")
    with pytest.raises(ValueError, match="unsupported"):
        DeploymentConfigurationPlanner().plan([_configuration(format="manifest")], run_id="run-1")