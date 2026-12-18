"""Shared adapter conformance suite.

The scenarios live in the repository's `conformance/scenarios` directory as YAML, so the
TypeScript and Python runners check every adapter against the same expectations. An
adapter's tests supply a factory that builds the adapter around a ScriptedModel: a fake
model backend that answers from the scenario's script and records what the model saw.

    from crewcompose_adapter.conformance import conformance_test
    test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))

A session store (a SessionStore backend package) runs the store cases the same way:

    from crewcompose_adapter.conformance import session_store_conformance_test
    test_store = session_store_conformance_test(lambda: MyStore(...), reopen=lambda: MyStore(...))
"""

from .agents import conformance_test, run_scenario
from .crews import REGISTRY_DIR, crew_conformance_test, crew_scenario_files, run_crew_scenario
from .evals import eval_conformance_host, eval_conformance_test, eval_scenario_dirs, run_eval_scenario
from .live_smoke import LiveSmokeResult, live_smoke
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
from .sources import FakeSources, check_source_expectations, register_fake_sources, watch_harness
from .stores import (
    StoreFactory,
    run_session_store_case,
    session_store_cases,
    session_store_conformance_test,
    turn_record,
)

__all__ = [
    "CONFORMANCE_DIR",
    "REGISTRY_DIR",
    "ConformanceFailure",
    "FakeRemote",
    "FakeSources",
    "LiveSmokeResult",
    "ReferenceAdapter",
    "ScriptStep",
    "ScriptedModel",
    "ScriptedToolCall",
    "StoreFactory",
    "check_source_expectations",
    "conformance_test",
    "crew_conformance_test",
    "crew_scenario_files",
    "eval_conformance_host",
    "eval_conformance_test",
    "eval_scenario_dirs",
    "live_smoke",
    "register_fake_sources",
    "run_crew_scenario",
    "run_eval_scenario",
    "run_scenario",
    "run_session_store_case",
    "scenario_files",
    "session_store_cases",
    "session_store_conformance_test",
    "start_fake_remote",
    "step_parts",
    "turn_record",
    "watch_harness",
]
