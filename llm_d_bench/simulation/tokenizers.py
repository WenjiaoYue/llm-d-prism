"""Server-managed tokenizer cache for simulation backends."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
from pathlib import Path

from .errors import SimulationConfigurationError

_locks: dict[str, asyncio.Lock] = {}


def tokenizer_cache_root() -> Path:
    configured = os.environ.get("SIMULATION_TOKENIZER_CACHE_DIR")
    return Path(configured or "~/.cache/llm-d-bench/tokenizers").expanduser().resolve()


def _tokenizer_paths(root: Path) -> tuple[Path, Path]:
    tokenizer = root / "tokenizer.json"
    config = root / "tokenizer_config.json"
    if not tokenizer.is_file() or not config.is_file():
        raise SimulationConfigurationError(f"Tokenizer cache is incomplete: {root}")
    try:
        for path in (tokenizer, config):
            value = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(value, dict):
                raise TypeError(f"{path.name} is not a JSON object")
    except (OSError, UnicodeError, ValueError, TypeError) as error:
        raise SimulationConfigurationError(f"Tokenizer cache is invalid: {error}") from error
    return tokenizer, config


def _configured_tokenizer() -> tuple[Path, Path] | None:
    value = os.environ.get("TRACE_REPLAYER_TOKENIZER")
    if not value:
        return None
    path = Path(value).expanduser().resolve()
    root = path if path.is_dir() else path.parent
    return _tokenizer_paths(root)


def model_cache_path(model_name: str) -> Path:
    readable = re.sub(r"[^A-Za-z0-9._-]+", "-", model_name).strip("-")[:80] or "model"
    digest = hashlib.sha256(model_name.encode("utf-8")).hexdigest()[:12]
    return tokenizer_cache_root() / f"{readable}-{digest}"


def _download_tokenizer(model_name: str, destination: Path) -> tuple[Path, Path]:
    try:
        from huggingface_hub import hf_hub_download
    except ImportError as error:
        raise SimulationConfigurationError("Tokenizer download requires the huggingface-hub package") from error

    destination.mkdir(parents=True, exist_ok=True)
    token = os.environ.get("HF_TOKEN") or None
    try:
        for filename in ("tokenizer.json", "tokenizer_config.json"):
            hf_hub_download(
                repo_id=model_name,
                filename=filename,
                local_dir=destination,
                token=token,
            )
        return _tokenizer_paths(destination)
    except Exception as error:
        raise SimulationConfigurationError(
            f"Unable to download the tokenizer for '{model_name}': {error}. "
            "Configure HF_TOKEN when the model repository requires authentication."
        ) from error


async def ensure_tokenizer(model_name: str) -> tuple[Path, Path]:
    configured = _configured_tokenizer()
    if configured is not None:
        return configured
    destination = model_cache_path(model_name)
    try:
        return _tokenizer_paths(destination)
    except SimulationConfigurationError:
        pass
    lock = _locks.setdefault(model_name, asyncio.Lock())
    async with lock:
        try:
            return _tokenizer_paths(destination)
        except SimulationConfigurationError:
            return await asyncio.to_thread(_download_tokenizer, model_name, destination)
