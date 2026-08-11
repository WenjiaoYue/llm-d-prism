"""Safe subprocess execution for simulation backends."""

from __future__ import annotations

import asyncio
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

from .errors import SimulationCancelledError, SimulationExecutionError


def utc_now() -> datetime:
    return datetime.now(UTC)


@dataclass
class CommandResult:
    return_code: int
    started_at: datetime
    completed_at: datetime
    stdout_path: Path
    stderr_path: Path


@dataclass
class RunContext:
    cancel_event: asyncio.Event
    log: Callable[[str], None]
    progress: Callable[[float, str], None]
    process: asyncio.subprocess.Process | None = None


def executable_availability(executable: str) -> dict:
    try:
        probe = subprocess.run(
            [executable, "--version"],
            capture_output=True,
            text=True,
            timeout=10,
            shell=False,
            check=False,
        )
    except FileNotFoundError:
        return {
            "available": False,
            "version": None,
            "unavailable_reason": f"Executable '{executable}' was not found in PATH",
        }
    except (OSError, subprocess.TimeoutExpired):
        return {"available": True, "version": None, "unavailable_reason": None}
    output = (probe.stdout or probe.stderr or "").strip().splitlines()
    version = output[0][:200] if probe.returncode == 0 and output else None
    return {"available": True, "version": version, "unavailable_reason": None}


async def terminate_process(process: asyncio.subprocess.Process, grace_seconds: float = 5) -> None:
    if process.returncode is not None:
        return
    process.terminate()
    try:
        await asyncio.wait_for(process.wait(), grace_seconds)
    except TimeoutError:
        process.kill()
        await process.wait()


async def _copy_stream(
    stream: asyncio.StreamReader,
    destination,
    log: Callable[[str], None],
) -> None:
    while chunk := await stream.read(64 * 1024):
        destination.write(chunk)
        destination.flush()
        message = chunk.decode("utf-8", errors="replace").rstrip()
        if message:
            log(message)


async def execute_command(
    executable: str,
    args: list[str],
    artifact_dir: Path,
    timeout_seconds: int,
    context: RunContext,
    progress_duration_seconds: float | None = None,
) -> CommandResult:
    artifact_dir.mkdir(parents=True, exist_ok=True)
    stdout_path = artifact_dir / "stdout.log"
    stderr_path = artifact_dir / "stderr.log"
    started_at = utc_now()
    with stdout_path.open("wb") as stdout, stderr_path.open("wb") as stderr:
        try:
            process = await asyncio.create_subprocess_exec(
                executable,
                *args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except OSError as error:
            raise SimulationExecutionError(str(error)) from error
        context.process = process
        assert process.stdout is not None and process.stderr is not None
        stdout_task = asyncio.create_task(_copy_stream(process.stdout, stdout, context.log))
        stderr_task = asyncio.create_task(_copy_stream(process.stderr, stderr, context.log))
        exit_task = asyncio.create_task(process.wait())
        cancel_task = asyncio.create_task(context.cancel_event.wait())
        timeout_task = asyncio.create_task(asyncio.sleep(timeout_seconds))
        progress_task: asyncio.Task | None = None
        if progress_duration_seconds and progress_duration_seconds > 0:
            started_monotonic = asyncio.get_running_loop().time()

            async def report_progress() -> None:
                while True:
                    elapsed = asyncio.get_running_loop().time() - started_monotonic
                    percent = min(90, 5 + elapsed / progress_duration_seconds * 85)
                    context.progress(
                        percent,
                        f"Simulation running · {elapsed:.0f}s / {progress_duration_seconds:.0f}s",
                    )
                    await asyncio.sleep(1)

            progress_task = asyncio.create_task(report_progress())
        try:
            done, _ = await asyncio.wait(
                {exit_task, cancel_task, timeout_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if cancel_task in done and cancel_task.result():
                await terminate_process(process)
                await asyncio.gather(stdout_task, stderr_task)
                raise SimulationCancelledError("Simulation was cancelled")
            if timeout_task in done:
                await terminate_process(process)
                await asyncio.gather(stdout_task, stderr_task)
                raise SimulationExecutionError(f"Simulation timed out after {timeout_seconds} seconds")
            return_code = exit_task.result()
            await asyncio.gather(stdout_task, stderr_task)
            if return_code != 0:
                tail = stderr_path.read_text(encoding="utf-8", errors="replace")[-2000:]
                raise SimulationExecutionError(f"Simulation exited with code {return_code}: {tail}")
            return CommandResult(
                return_code=return_code,
                started_at=started_at,
                completed_at=utc_now(),
                stdout_path=stdout_path,
                stderr_path=stderr_path,
            )
        except asyncio.CancelledError:
            await terminate_process(process)
            await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
            raise
        finally:
            for task in (exit_task, cancel_task, timeout_task):
                if not task.done():
                    task.cancel()
            if progress_task is not None:
                progress_task.cancel()
            await asyncio.gather(
                exit_task,
                cancel_task,
                timeout_task,
                *((progress_task,) if progress_task is not None else ()),
                return_exceptions=True,
            )
            context.process = None
