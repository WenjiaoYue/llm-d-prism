import json
import subprocess
from pathlib import Path

from llm_d_bench.core.run_models import RunResult
from llm_d_bench.core.run_store import JsonRunStore
from llm_d_bench.services.evaluate_service import EvaluateService
from llm_d_bench.services.prism_publication import PrismResultExporter


def _successful_run(store: JsonRunStore):
    run = EvaluateService().create_run(
        store=store,
        name="Prism consumer contract",
        guides=[
            {
                "guide_ref": "optimized-baseline",
                "model_id": "qwen3",
                "deployment_config": {"hardware_name": "H100", "accelerator_count": 8},
            }
        ],
        workloads=[{"workload_id": "interactive", "avg_input_tokens": 128, "avg_output_tokens": 32}],
    )
    case = run.cases[0]
    store.record_case_result(
        run.id,
        case.id,
        RunResult(
            run_id=run.id,
            run_case_id=case.id,
            guide_id=case.guide_id,
            workload_id=case.workload_id,
            metrics={"throughput_tps": 123.0, "ttft_ms_p95": 45.0},
        ),
    )
    persisted = store.get_run(run.id)
    assert persisted is not None
    return persisted


def test_python_brv02_export_is_accepted_by_prism_consumer(tmp_path: Path) -> None:
    store = JsonRunStore(base_dir=str(tmp_path / "run_store"))
    payload_path = tmp_path / "prism-payload.json"
    payload_path.write_text(json.dumps(PrismResultExporter().export(_successful_run(store))), encoding="utf-8")

    repository_root = Path(__file__).resolve().parents[2]
    tsx = repository_root / "node_modules" / ".bin" / "tsx"
    assert tsx.is_file(), "Prism's tsx runtime is required to validate the result consumer contract"
    script = """
import fs from 'node:fs';
import { PrismResultPayloadSchema } from './server/results/api.ts';
import { validatePrismUploadStructure } from './src/utils/benchmarkValidator.js';
import { parseReportV02, stageToEntry } from './src/utils/benchmarkReportV02Parser.js';

const payload = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
if (PrismResultPayloadSchema.safeParse(payload).success === false) {
  throw new Error('Prism result payload schema rejected the Python export');
}
const validation = validatePrismUploadStructure(payload, { isUpload: true });
if (validation.isValid === false) {
  throw new Error(validation.errors.join('; '));
}
const stage = parseReportV02(payload.entries[0].raw_report, payload.entries[0].filename);
const entry = stage === null ? null : stageToEntry(stage);
if (entry === null || entry === undefined || entry.model_name === '' || entry.throughput === null) {
  throw new Error('Prism parser produced no usable normalized entry');
}
console.log(JSON.stringify({ model: entry.model_name, throughput: entry.throughput }));
"""
    completed = subprocess.run(
        [str(tsx), "--input-type=module", "-e", script, str(payload_path)],
        cwd=repository_root,
        text=True,
        capture_output=True,
        check=False,
    )

    assert completed.returncode == 0, completed.stderr
    normalized = json.loads(completed.stdout)
    assert normalized == {"model": "qwen3", "throughput": 123.0}