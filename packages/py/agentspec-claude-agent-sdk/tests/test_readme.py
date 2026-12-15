import re
from pathlib import Path

from agentspec_adapter import capability_table
from agentspec_claude_agent_sdk import CAPABILITIES


def test_readme_carries_the_current_capability_matrix() -> None:
    readme = (Path(__file__).parents[1] / "README.md").read_text(encoding="utf-8")
    match = re.search(r"<!-- capabilities:start -->\n(.*?)\n<!-- capabilities:end -->", readme, re.S)
    assert match is not None
    assert match.group(1) == capability_table(CAPABILITIES), "regenerate the README matrix with capability_table(CAPABILITIES)"
