import json
from pathlib import Path

from crewcompose import DirectoryRegistry
from crewcompose_adapter import SessionPlan, create_crew
from crewcompose_adapter.conformance import REGISTRY_DIR, ReferenceAdapter, ScriptedModel

REGISTRY = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")


class _CountingSession:
    """Counts the turns sent to one session, so a fresh session is told apart from a reused one."""

    def __init__(self, queue: list[str]) -> None:
        self._queue = queue
        self.turns = 0

    async def send(self, _text: str) -> str:
        self.turns += 1
        return self._queue.pop(0) if self._queue else f"turn {self.turns}"

    async def close(self) -> None:
        pass


class _Counting(ReferenceAdapter):
    """A harness that counts, per member, how many sessions it opens: a fresh session every
    iteration opens once per iteration; a session reused across iterations would open once total."""

    def __init__(self, replies: dict[str, list[str]] | None = None) -> None:
        super().__init__(ScriptedModel())
        self.opens: dict[str, int] = {}
        # Shared across sessions (not reset per open), so a scripted reply is consumed once across the whole run.
        self._queues = {member: list(texts) for member, texts in (replies or {}).items()}
        self.sessions: list[_CountingSession] = []

    async def create_session(self, plan: SessionPlan) -> _CountingSession:
        member = plan.agent.name
        self.opens[member] = self.opens.get(member, 0) + 1
        session = _CountingSession(self._queues.setdefault(member, []))
        self.sessions.append(session)
        return session


def crew_file(tmp_path: Path, crew: dict[str, object]) -> Path:
    (tmp_path / "crew.yaml").write_text(json.dumps(crew))
    return tmp_path / "crew.yaml"


async def test_plain_member_body_gets_a_fresh_session_each_iteration(tmp_path: Path) -> None:
    (tmp_path / "worker.yaml").write_text("spec: agent/v1\nname: worker\nprompt: You refine the answer.\n")
    path = crew_file(
        tmp_path,
        {
            "spec": "crew/v1",
            "name": "loop-isolation-member",
            "pattern": "loop@1",
            "members": {"worker": {"agent": "file:./worker.yaml"}},
            "loop": {"max_iterations": 3, "body": "worker"},
        },
    )
    adapter = _Counting()
    crew = await create_crew(path, adapter, registry=REGISTRY)
    result = await crew.run("Refine this.")

    assert adapter.opens["worker"] == 3, "each of the 3 iterations should open its own session for the member body"
    assert result.text == "turn 1", "the last iteration's session should have no memory of the earlier iterations"


async def test_nested_pattern_body_gets_a_fresh_session_each_iteration_too(tmp_path: Path) -> None:
    (tmp_path / "writer.yaml").write_text("spec: agent/v1\nname: writer\nprompt: You write release notes.\n")
    (tmp_path / "editor.yaml").write_text("spec: agent/v1\nname: editor\nprompt: You edit release notes.\n")
    path = crew_file(
        tmp_path,
        {
            "spec": "crew/v1",
            "name": "loop-isolation-nested",
            "pattern": "loop@1",
            "members": {"writer": {"agent": "file:./writer.yaml"}, "editor": {"agent": "file:./editor.yaml"}},
            "loop": {
                "max_iterations": 3,
                "until": {"decision": "pass"},
                "body": {"pattern": "review@1", "review": {"generator": "writer", "critic": "editor"}},
            },
        },
    )
    adapter = _Counting(replies={"editor": ["fail", "pass"]})
    crew = await create_crew(path, adapter, registry=REGISTRY)
    result = await crew.run("Write the release notes.")

    assert result.decision == "pass"
    assert adapter.opens["writer"] == 2, "the generator should get its own session each of the 2 iterations it ran"
    assert adapter.opens["editor"] == 2, "the critic should get its own session each of the 2 iterations it ran"
