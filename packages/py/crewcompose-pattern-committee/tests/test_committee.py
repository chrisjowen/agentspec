from crewcompose_adapter.conformance import ReferenceAdapter, crew_conformance_test
from crewcompose_pattern_committee import parse_vote, tally


def test_reads_the_first_option_named_in_a_reply() -> None:
    assert parse_vote("Approve - fine by me.", ["approve", "reject"]) == "approve"
    assert parse_vote("I lean to\nreject, then approve", ["approve", "reject"]) == "reject"
    assert parse_vote("pre-approve", ["approve"]) is None


def test_tallies_by_method() -> None:
    assert tally({"a": "x", "b": "x", "c": "y"}, "majority", ["x", "y"]).winner == "x"
    assert tally({"a": "x", "b": "y"}, "majority", ["x", "y"]).leading == ["x", "y"]
    assert tally({"a": "x", "b": None}, "unanimous", ["x"]).winner is None
    assert tally({"a": "x", "b": "y", "c": None}, "plurality", ["x", "y"]).winner is None


test_crew_conformance = crew_conformance_test(ReferenceAdapter, patterns=["committee@1"])
