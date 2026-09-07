"""Shared filesystem path helpers."""

from __future__ import annotations

import os
from pathlib import Path

# Prism already keeps its own persistent/cache data under the current OS
# user's home directory (see e.g. ``llm_d_bench.cluster.settings``'s cluster
# data directory, and Simulation's tokenizer/backend caches in
# ``llm_d_bench.simulation.incluster``). Reusing that same base -- instead of
# the shared, system-wide ``tempfile.gettempdir()`` (usually ``/tmp``) -- for
# scratch/render directories keeps them private to the current user by
# default. That avoids two problems seen on hosts shared by multiple Linux
# accounts (e.g. several Prism backend instances each running as a different
# user): (1) whichever user's process creates a shared ``/tmp/prism-*``
# directory first "owns" it, so any other user's process that later tries to
# create/write inside it fails with ``PermissionError`` (errno 13); (2)
# ``/tmp`` can be a shared, often space-constrained filesystem, whereas each
# user's own cache directory is not contended by other accounts.
_SCRATCH_DIRECTORY_DEFAULT = Path("~/.cache/llm-d-bench/tmp").expanduser()


def prism_temp_root(*parts: str) -> Path:
    """Return a scratch directory under Prism's per-user cache directory.

    Overridable via ``PRISM_SCRATCH_DIR`` for the same reasons the cluster
    and simulation caches are independently overridable.
    """
    root = Path(os.environ.get("PRISM_SCRATCH_DIR", str(_SCRATCH_DIRECTORY_DEFAULT))).expanduser()
    for part in parts:
        root = root / part
    return root
