import re
from pathlib import Path

from crewcompose_adapter import capability_table, crew_capability_table
from crewcompose_claude_agent_sdk import CAPABILITIES, CREW_CAPABILITIES

README = (Path(__file__).parents[1] / "README.md").read_text(encoding="utf-8")


def test_readme_carries_the_current_capability_matrix() -> None:
    match = re.search(r"<!-- capabilities:start -->\n(.*?)\n<!-- capabilities:end -->", README, re.S)
    assert match is not None
    assert match.group(1) == capability_table(CAPABILITIES), (
        "regenerate the README matrix with capability_table(CAPABILITIES)"
    )


def test_readme_carries_the_current_crew_capabilities() -> None:
    match = re.search(r"<!-- crew-capabilities:start -->\n(.*?)\n<!-- crew-capabilities:end -->", README, re.S)
    assert match is not None
    assert match.group(1) == crew_capability_table(CREW_CAPABILITIES), (
        "regenerate the README table with crew_capability_table(CREW_CAPABILITIES)"
    )
