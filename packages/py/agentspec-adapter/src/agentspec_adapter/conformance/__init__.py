"""Shared adapter conformance suite.

The scenarios live in the repository's `conformance/scenarios` directory as YAML, so the
TypeScript and Python runners check every adapter against the same expectations. An
adapter's tests supply a factory that builds the adapter around a ScriptedModel: a fake
model backend that answers from the scenario's script and records what the model saw.

    from agentspec_adapter.conformance import conformance_test
    test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
"""

from .agents import LiveSmokeResult, conformance_test, live_smoke, run_scenario
from .crews import REGISTRY_DIR, crew_conformance_test, crew_scenario_files, run_crew_scenario
from .evals import eval_conformance_host, eval_conformance_test, eval_scenario_dirs, run_eval_scenario
from .reference import ReferenceAdapter
from .scripted import (
    CONFORMANCE_DIR,
    ConformanceFailure,
    FakeRemote,
    ScriptedModel,
    ScriptedToolCall,
    ScriptStep,
    scenario_files,
    start_fake_remote,
    step_parts,
)

__all__ = [
    "CONFORMANCE_DIR",
    "REGISTRY_DIR",
    "ConformanceFailure",
    "FakeRemote",
    "LiveSmokeResult",
    "ReferenceAdapter",
    "ScriptStep",
    "ScriptedModel",
    "ScriptedToolCall",
    "conformance_test",
    "crew_conformance_test",
    "crew_scenario_files",
    "eval_conformance_host",
    "eval_conformance_test",
    "eval_scenario_dirs",
    "live_smoke",
    "run_crew_scenario",
    "run_eval_scenario",
    "run_scenario",
    "scenario_files",
    "start_fake_remote",
    "step_parts",
]
