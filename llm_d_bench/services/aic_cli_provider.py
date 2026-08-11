"""Sandbox-owned subprocess adapter for the AI Configurator CLI."""

from __future__ import annotations

import asyncio
import csv
import json
from pathlib import Path
import subprocess
import tempfile
from typing import Any, Callable

from llm_d_bench.services.aic_provider import CandidateBatch


ProcessRunner = Callable[..., subprocess.CompletedProcess[str]]


class AIConfiguratorCLIProvider:
    """Generate PD seeds through a bounded, argv-only AI Configurator invocation."""

    def __init__(
        self,
        executable: str = "aiconfigurator",
        *,
        runner: ProcessRunner = subprocess.run,
        version: str = "cli-v1",
        temporary_directory: Callable[[], tempfile.TemporaryDirectory[str]] | None = None,
    ) -> None:
        self._executable = executable
        self._runner = runner
        self._version = version
        self._temporary_directory = temporary_directory or tempfile.TemporaryDirectory

    async def generate(self, request: dict[str, Any]) -> CandidateBatch:
        system_name = str(request.get("aic_system_name") or "").strip()
        if not system_name:
            raise ValueError("aic_system_name is required for AI Configurator CLI generation")

        with self._temporary_directory() as directory:
            output_dir = Path(directory)
            input_path = output_dir / "aic_exp.json"
            input_path.write_text(json.dumps(self._build_experiment(request), sort_keys=True), encoding="ascii")
            command = self._build_command(request, input_path, output_dir)
            completed = await asyncio.to_thread(
                self._runner,
                command,
                capture_output=True,
                text=True,
                timeout=int(request.get("aic_cli_timeout_seconds") or 120),
                check=False,
            )
            if completed.returncode != 0:
                detail = (completed.stderr or completed.stdout or "").strip()[-1000:]
                raise RuntimeError(f"AI Configurator invocation failed: returncode={completed.returncode}, output={detail}")

            csv_path = self._find_candidates_csv(output_dir)
            if csv_path is None:
                raise RuntimeError("AI Configurator output missing best_config_topn.csv")
            candidates = self._parse_candidates(csv_path)
            if not candidates:
                raise RuntimeError("AI Configurator output contained no valid PD candidates")
            return CandidateBatch(
                candidates=candidates,
                provider_name="aiconfigurator-cli",
                provider_version=self._version,
                source_payload={
                    "system_name": system_name,
                    "model_path": request.get("aic_model_path") or request.get("model_name"),
                    "candidate_csv": csv_path.name,
                },
            )

    @staticmethod
    def _build_experiment(request: dict[str, Any]) -> dict[str, Any]:
        experiment = {
            "serving_mode": "disagg",
            "total_gpus": request["total_gpus"],
            "isl": request.get("aic_isl", 1024),
            "osl": request.get("aic_osl", 256),
            "prefix": request.get("aic_prefix", 0),
            "ttft": (request.get("constraints") or {}).get("ttft_ms", 2000.0),
            "tpot": (request.get("constraints") or {}).get("tpot_ms", 30.0),
            "prefill_model_path": request.get("aic_model_path") or request["model_name"],
            "decode_model_path": request.get("aic_model_path") or request["model_name"],
            "prefill_system_name": request["aic_system_name"],
            "decode_system_name": request["aic_system_name"],
            "prefill_backend_name": request.get("aic_backend_name", "vllm"),
            "decode_backend_name": request.get("aic_backend_name", "vllm"),
        }
        if request.get("aic_backend_version"):
            experiment["prefill_backend_version"] = request["aic_backend_version"]
            experiment["decode_backend_version"] = request["aic_backend_version"]
        return {"exps": ["pd_search_auto_aic"], "pd_search_auto_aic": experiment}

    def _build_command(self, request: dict[str, Any], input_path: Path, output_dir: Path) -> list[str]:
        return [
            self._executable, "cli", "exp", "--yaml-path", str(input_path),
            "--top-n", str(request.get("aic_cli_top_n", 5)), "--no-color",
            "--save-dir", str(output_dir),
        ]

    @staticmethod
    def _find_candidates_csv(output_dir: Path) -> Path | None:
        return next(output_dir.rglob("best_config_topn.csv"), None)

    @staticmethod
    def _parse_candidates(csv_path: Path) -> list[dict[str, Any]]:
        candidates = []
        with csv_path.open(newline="", encoding="utf-8") as csv_file:
            for row in csv.DictReader(csv_file):
                try:
                    candidates.append({
                        "prefill_tp": int(float(row["(p)tp"])),
                        "prefill_replicas": int(float(row["(p)workers"])),
                        "decode_tp": int(float(row["(d)tp"])),
                        "decode_replicas": int(float(row["(d)workers"])),
                    })
                except (KeyError, TypeError, ValueError):
                    continue
        return candidates