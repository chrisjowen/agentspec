from crewcompose_adapter.conformance import ScriptedModel, conformance_test, crew_conformance_test
from crewcompose_claude_agent_sdk import ClaudeAgentSdkAdapter
from crewcompose_claude_agent_sdk.testing import scripted_claude_adapter


def adapter(script: ScriptedModel) -> ClaudeAgentSdkAdapter:
    return scripted_claude_adapter(script, on_notice=lambda _: None)


TEXT_ONLY = "Claude Code answers with text only, so a model cannot answer with a file"
test_conformance = conformance_test(adapter, skip={"55-io-output-refused": TEXT_ONLY})
test_crew_conformance = crew_conformance_test(adapter)
