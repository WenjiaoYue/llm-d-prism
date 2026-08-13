"""Safe asynchronous command execution for monitoring services."""

from __future__ import annotations

import asyncio
import shutil
from dataclasses import dataclass


@dataclass(frozen=True)
class CommandResult:
    argv: tuple[str, ...]
    returncode: int
    stdout: str
    stderr: str


class CommandNotFoundError(FileNotFoundError):
    """Raised when a required executable is unavailable."""


class CommandRunner:
    def executable(self, name: str) -> str | None:
        return shutil.which(name)

    async def run(self, argv: list[str], timeout: float = 10) -> CommandResult:
        if not argv:
            raise ValueError("Command cannot be empty")
        executable = self.executable(argv[0])
        if executable is None:
            raise CommandNotFoundError(f"{argv[0]} is not installed")
        process = await asyncio.create_subprocess_exec(
            executable,
            *argv[1:],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout)
        except TimeoutError:
            process.kill()
            await process.wait()
            raise
        return CommandResult(
            argv=tuple(argv),
            returncode=process.returncode or 0,
            stdout=stdout.decode(errors="replace"),
            stderr=stderr.decode(errors="replace"),
        )
