"""AIPerf simulation backend and managed installation."""

from __future__ import annotations

import asyncio
import fcntl
import os
import shutil
import subprocess
import sys
from pathlib import Path

from .backends import AIPerfBackendBase
from .errors import SimulationConfigurationError
from .process import RunContext


class AIPerfBackend(AIPerfBackendBase):
    VERSION = "0.12.0"
    _install_lock = asyncio.Lock()

    @property
    def executable(self) -> str:
        configured = os.environ.get("AIPERF_EXECUTABLE")
        if configured:
            return str(Path(configured).expanduser())
        return shutil.which("aiperf") or str(self.managed_executable_path())

    @staticmethod
    def managed_executable_path() -> Path:
        return Path(sys.executable).resolve().parent / "aiperf"

    def descriptor(self) -> dict:
        executable = self.executable
        available = bool(Path(executable).is_file() or shutil.which(executable))
        configured = bool(os.environ.get("AIPERF_EXECUTABLE"))
        return {
            "name": self.name,
            "display_name": self.display_name,
            "api_version": 1,
            "available": available or not configured,
            "version": self.backend_version(None),
            "unavailable_reason": (
                f"Configured AIPerf executable '{executable}' was not found" if configured and not available else None
            ),
            "managed_installation": not available and not configured,
            "scenarios": self.scenarios,
            "capabilities": {**self.capabilities, "trace_formats": self.trace_formats},
        }

    def backend_version(self, detected_version: str | None) -> str:
        return detected_version or self.VERSION

    @classmethod
    def _install(cls, destination: Path) -> None:
        cache = (
            Path(
                os.environ.get(
                    "SIMULATION_BACKEND_CACHE_DIR",
                    "~/.cache/llm-d-bench/backends",
                )
            )
            .expanduser()
            .resolve()
        )
        lock_root = cache / cls.name
        lock_root.mkdir(parents=True, exist_ok=True)
        with lock_root.joinpath(".install.lock").open("w", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if destination.is_file():
                return
            try:
                result = subprocess.run(
                    [
                        sys.executable,
                        "-m",
                        "pip",
                        "install",
                        "--disable-pip-version-check",
                        f"aiperf=={cls.VERSION}",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=1800,
                    shell=False,
                    check=False,
                )
            except subprocess.TimeoutExpired as error:
                raise SimulationConfigurationError("AIPerf installation timed out after 30 minutes") from error
            if result.returncode != 0 or not destination.is_file():
                detail = (result.stderr or result.stdout or "pip install failed").strip()
                raise SimulationConfigurationError(f"Unable to install AIPerf: {detail[-2000:]}")

    async def prepare_executable(self, context: RunContext) -> str:
        executable = self.executable
        if Path(executable).is_file() or shutil.which(executable):
            return executable
        if os.environ.get("AIPERF_EXECUTABLE"):
            raise SimulationConfigurationError(f"Configured AIPerf executable '{executable}' was not found")
        async with self._install_lock:
            destination = self.managed_executable_path()
            if not destination.is_file():
                context.log(
                    f"AIPerf was not found; installing version {self.VERSION} "
                    f"into the active Python environment at {Path(sys.executable).parent}"
                )
                await asyncio.to_thread(self._install, destination)
                context.log(f"AIPerf installation completed: {destination}")
            return str(destination)
