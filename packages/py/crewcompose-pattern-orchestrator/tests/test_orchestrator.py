from crewcompose_adapter.conformance import ReferenceAdapter, crew_conformance_test

test_crew_conformance = crew_conformance_test(ReferenceAdapter, patterns=["orchestrator@1"])
