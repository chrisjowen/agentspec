from crewcompose_adapter.conformance import ScriptedModel, conformance_test, crew_conformance_test
from crewcompose_deepagents import DeepAgentsAdapter
from crewcompose_deepagents.testing import ScriptedChatModel


def adapter(script: ScriptedModel) -> DeepAgentsAdapter:
    return DeepAgentsAdapter(model=ScriptedChatModel(script), on_notice=lambda _: None)


test_conformance = conformance_test(adapter)
test_crew_conformance = crew_conformance_test(adapter)
