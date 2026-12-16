from agentspec_adapter.conformance import ScriptedModel, conformance_test, crew_conformance_test
from agentspec_claude_agent_sdk import ClaudeAgentSdkAdapter
from agentspec_claude_agent_sdk.testing import scripted_claude_adapter


def adapter(script: ScriptedModel) -> ClaudeAgentSdkAdapter:
    return scripted_claude_adapter(script, on_notice=lambda _: None)


test_conformance = conformance_test(adapter)
test_crew_conformance = crew_conformance_test(adapter)
