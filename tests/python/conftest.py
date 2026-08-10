from __future__ import annotations

import sys
from pathlib import Path


def _ensure_local_src_first() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    src_path = repo_root / "src"
    src_str = str(src_path)
    if src_str in sys.path:
        sys.path.remove(src_str)
    sys.path.insert(0, src_str)


_ensure_local_src_first()
