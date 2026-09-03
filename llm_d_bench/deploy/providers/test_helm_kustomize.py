from llm_d_bench.deploy.providers.helm_kustomize import HelmKustomizeGuideAdapter


def test_patch_documents_sets_xpu_startup_budget_and_model_length():
    documents = [
        {
            "kind": "Deployment",
            "spec": {
                "replicas": 1,
                "template": {
                    "spec": {
                        "containers": [{
                            "name": "modelserver",
                            "image": "old:image",
                            "args": ["exec vllm serve Qwen/Old --tensor-parallel-size=1"],
                        }],
                    },
                },
            },
        },
        {
            "kind": "ResourceClaimTemplate",
            "spec": {"spec": {"devices": {"requests": [{"exactly": {"count": 1}}]}}},
        },
    ]
    parameters = {
        "replicas": 1,
        "image": "new:image",
        "mount_path": "",
        "model": "Qwen/Qwen3-8B",
        "tensor_parallel_size": 1,
        "max_model_len": 16384,
        "custom_parameters": [],
        "environment": {},
    }

    HelmKustomizeGuideAdapter._patch_documents(documents, parameters)

    deployment = documents[0]
    command = deployment["spec"]["template"]["spec"]["containers"][0]["args"][0]
    assert deployment["spec"]["progressDeadlineSeconds"] == 1800
    assert "--max-model-len=16384" in command

