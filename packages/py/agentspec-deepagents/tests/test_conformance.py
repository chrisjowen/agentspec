from agentspec_adapter.conformance import conformance_test
from agentspec_deepagents import DeepAgentsAdapter
from agentspec_deepagents.testing import ScriptedChatModel

test_conformance = conformance_test(lambda script: DeepAgentsAdapter(model=ScriptedChatModel(script), on_notice=lambda _: None))
