"""Runtime ports used to execute an Evaluate suite in the sandbox."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

from llm_d_bench.services.optimalbench_suite_core import (
    AsyncDeploy,
    AsyncScenario,
    AsyncTeardown,
    OptimalBenchSuiteCore,
    ValuesGenerator,
)


@dataclass(frozen=True)
class SuiteRuntime:
    """External execution capabilities required by the extracted suite core.

    Kubernetes deployment, benchmark transport, and cleanup are intentionally
    supplied by the deployment environment rather than imported from a legacy
    monolith or third-party source tree.
    """

    generate_values: ValuesGenerator
    deploy: AsyncDeploy
    run_scenario: AsyncScenario
    teardown: AsyncTeardown
    root_exists: Callable = lambda path: path.exists()

    def __post_init__(self) -> None:
        ports = {
            "generate_values": self.generate_values,
            "deploy": self.deploy,
            "run_scenario": self.run_scenario,
            "teardown": self.teardown,
            "root_exists": self.root_exists,
        }
        invalid = [name for name, port in ports.items() if not callable(port)]
        if invalid:
            raise ValueError(f"suite runtime ports must be callable: {', '.join(invalid)}")

    def build_core(self) -> OptimalBenchSuiteCore:
        """Create the sandbox-owned core bound to this runtime's ports."""
        return OptimalBenchSuiteCore(
            generate_values=self.generate_values,
            deploy=self.deploy,
            run_scenario=self.run_scenario,
            teardown=self.teardown,
            root_exists=self.root_exists,
        )