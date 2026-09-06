# Prism Configuration API

FastAPI implementation of the configuration contract in [aiconfiguration.md](../../aiconfiguration.md).

## Run locally

From the repository root, in an environment containing the packages in `requirements.txt`:

```sh
python -m uvicorn llm_d_bench.api.main:app --host 127.0.0.1 --port 8090
```

The backend follows the same module boundary as Prism's Simulation workflow:

- `llm_d_bench.api.main` owns the minimal FastAPI application and health endpoint.
- `configuration.router` owns HTTP request handling and error translation.
- `configuration.models` defines API contracts.
- `configuration.service` owns resolve, render, and persistence orchestration.
- `configuration.normalizers`, `validators`, and `capability` implement domain operations.

`llm_d_bench.configuration.app:app` remains available as a compatibility import.

Prism's Express server proxies `/api/configurations/{resolve,render,save}` to this service. Override the upstream with `CONFIGURATION_API_URL`; override the save directory with `CONFIGURATION_OUTPUT_DIR` (the default is `~/.cache/llm-d-bench/configurations`). The logical file path returned to Deploy is `/configs/<file>`.

The resolve operation calls the in-process AIConfigurator adapter in `llm_d_bench.aic` before normalization and validation. The adapter uses the pinned `aiconfigurator` nightly wheel and does not require a separate prediction service.
