from agentspec_adapter.conformance import conformance_test
from agentspec_claude_agent_sdk.testing import scripted_claude_adapter

test_conformance = conformance_test(lambda script: scripted_claude_adapter(script, on_notice=lambda _: None))
