"""Deployment worker failure reporting tests."""

from types import SimpleNamespace

from llm_d_bench.deploy.worker import DeploymentRunWorker


def test_failure_detail_reports_invalid_hugging_face_model() -> None:
    execution = SimpleNamespace(
        diagnostics=SimpleNamespace(
            value={
                "reasons": ['error: deployment "modelserver" exceeded its progress deadline'],
                "snapshot": {
                    "modelserver_logs": (
                        "(APIServer pid=1) OSError: Qwen/Qwen3-0.3B is not a local folder and is not a valid "
                        "model identifier listed on 'https://huggingface.co/models'"
                    ),
                },
            }
        )
    )

    assert DeploymentRunWorker._failure_detail(execution) == (
        'modelserver could not access model "Qwen/Qwen3-0.3B": verify the model ID; if it is private or gated, '
        "enter a Hugging Face token below and retry"
    )


def test_failure_detail_reports_gated_hugging_face_model() -> None:
    execution = SimpleNamespace(
        diagnostics=SimpleNamespace(
            value={
                "snapshot": {
                    "modelserver_logs": "OSError: You are trying to access a gated repo. Request access first."
                }
            }
        )
    )

    assert DeploymentRunWorker._failure_detail(execution) == (
        "modelserver could not access the Hugging Face model: if it is private or gated, "
        "enter a Hugging Face token below and retry"
    )


def test_failure_detail_falls_back_to_readiness_reason() -> None:
    execution = SimpleNamespace(
        diagnostics=SimpleNamespace(
            value={"reasons": ['error: deployment "modelserver" exceeded its progress deadline']}
        )
    )

    assert DeploymentRunWorker._failure_detail(execution) == (
        "['error: deployment \"modelserver\" exceeded its progress deadline']"
    )