"""Trace-Replayer simulation backend and managed installation."""

from __future__ import annotations

import asyncio
import fcntl
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from .backends import TraceReplayerBackendBase
from .errors import SimulationConfigurationError
from .process import RunContext


class TraceReplayerBackend(TraceReplayerBackendBase):
    VERSION = "0.2.0"
    REPOSITORY = "https://github.com/blitz-serving/trace-replayer.git"
    REVISION = "84c9193ac67ebbf0e08db161bc9b048d597c2f80"
    _install_lock = asyncio.Lock()

    @property
    def executable(self) -> str:
        configured = os.environ.get("TRACE_REPLAYER_EXECUTABLE")
        if configured:
            return str(Path(configured).expanduser())
        return shutil.which("trace-replayer") or str(self.managed_executable_path())

    @classmethod
    def managed_executable_path(cls) -> Path:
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
        return cache / cls.name / cls.REVISION / "bin" / cls.name

    def descriptor(self) -> dict:
        executable = self.executable
        available = bool(Path(executable).is_file() or shutil.which(executable))
        configured = bool(os.environ.get("TRACE_REPLAYER_EXECUTABLE"))
        missing = [tool for tool in ("cargo", "git") if shutil.which(tool) is None]
        return {
            "name": self.name,
            "display_name": self.display_name,
            "api_version": 1,
            "available": available or (not configured and not missing),
            "version": self.backend_version(None),
            "unavailable_reason": (
                f"Configured Trace-Replayer executable '{executable}' was not found"
                if configured and not available
                else (
                    "Trace-Replayer is not installed and automatic installation requires: " + ", ".join(missing)
                    if not available and missing
                    else None
                )
            ),
            "managed_installation": not available and not configured,
            "scenarios": self.scenarios,
            "capabilities": {**self.capabilities, "trace_formats": self.trace_formats},
        }

    def backend_version(self, detected_version: str | None) -> str:
        return detected_version or f"{self.VERSION}+{self.REVISION[:12]}"

    @classmethod
    def _install(cls, destination: Path) -> None:
        destination.parent.mkdir(parents=True, exist_ok=True)
        lock_path = destination.parents[1] / ".install.lock"
        with lock_path.open("w", encoding="utf-8") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if destination.is_file():
                return
            cargo = shutil.which("cargo")
            git = shutil.which("git")
            if cargo is None or git is None:
                missing = [name for name, path in (("cargo", cargo), ("git", git)) if path is None]
                raise SimulationConfigurationError(
                    "Automatic Trace-Replayer installation requires: " + ", ".join(missing)
                )
            temporary = Path(
                tempfile.mkdtemp(
                    prefix=".trace-replayer-",
                    dir=destination.parents[3],
                )
            )
            try:
                result = subprocess.run(
                    [
                        cargo,
                        "install",
                        "--git",
                        cls.REPOSITORY,
                        "--rev",
                        cls.REVISION,
                        "--bin",
                        "client",
                        "--root",
                        str(temporary),
                        "--locked",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=1800,
                    shell=False,
                    check=False,
                    env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                )
                installed = temporary / "bin" / "client"
                if result.returncode != 0 or not installed.is_file():
                    detail = (result.stderr or result.stdout or "cargo install failed").strip()
                    raise SimulationConfigurationError(f"Unable to install Trace-Replayer: {detail[-2000:]}")
                installed.chmod(0o755)
                os.replace(installed, destination)
            except subprocess.TimeoutExpired as error:
                raise SimulationConfigurationError("Trace-Replayer installation timed out after 30 minutes") from error
            finally:
                shutil.rmtree(temporary, ignore_errors=True)

    async def prepare_executable(self, context: RunContext) -> str:
        executable = self.executable
        if Path(executable).is_file() or shutil.which(executable):
            return executable
        if os.environ.get("TRACE_REPLAYER_EXECUTABLE"):
            raise SimulationConfigurationError(f"Configured Trace-Replayer executable '{executable}' was not found")
        async with self._install_lock:
            destination = self.managed_executable_path()
            if not destination.is_file():
                context.log(
                    f"Trace-Replayer was not found; installing pinned revision {self.REVISION[:12]} to {destination}"
                )
                await asyncio.to_thread(self._install, destination)
                context.log(f"Trace-Replayer installation completed: {destination}")
            return str(destination)
