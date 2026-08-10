"""Architecture guardrails for the sandbox-owned control plane."""

import ast
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SANDBOX_ROOTS = (ROOT / "src", ROOT / "tests" / "python")
FORBIDDEN_IMPORT_ROOT = "third_party"
FORBIDDEN_PATH = f"{FORBIDDEN_IMPORT_ROOT}/optimalbench"


def test_sandbox_source_and_tests_do_not_depend_on_vendored_optimalbench() -> None:
    violations: list[str] = []
    for sandbox_root in SANDBOX_ROOTS:
        for file_path in sandbox_root.rglob("*.py"):
            source = file_path.read_text(encoding="utf-8")
            if FORBIDDEN_PATH in source:
                violations.append(f"{file_path.relative_to(ROOT)} references vendored path")
                continue
            tree = ast.parse(source, filename=str(file_path))
            for node in ast.walk(tree):
                module = node.module if isinstance(node, ast.ImportFrom) else None
                names = [alias.name for alias in node.names] if isinstance(node, (ast.Import, ast.ImportFrom)) else []
                imported = [module] if module else names
                if any(name and name.split(".")[0] == FORBIDDEN_IMPORT_ROOT for name in imported):
                    violations.append(f"{file_path.relative_to(ROOT)} imports vendored source")
    assert violations == []