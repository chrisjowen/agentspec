"""Port of test/recorder.test.ts."""

from crewcompose_adapter.handlers import PolicyEvent, SessionInfo
from crewcompose_adapter.policy import Decision, PolicyTrace
from crewcompose_adapter.sessions.recorder import TurnRecorder

_SESSION = SessionInfo("s1", "desk", {})


def _trace(name: str, tool: str, data: dict) -> PolicyTrace:
    return PolicyTrace(PolicyEvent(name, data, _SESSION, tool=tool), Decision("allow"))


def test_matches_after_tool_call_to_its_before_tool_call_by_args_for_concurrent_calls() -> None:
    recorder = TurnRecorder()
    recorder.observe(_trace("before_tool_call", "search", {"args": {"q": "a"}}))
    recorder.observe(_trace("before_tool_call", "search", {"args": {"q": "b"}}))
    # Call "a" started first but finishes first too, while "b" is still pending.
    recorder.observe(_trace("after_tool_call", "search", {"args": {"q": "a"}, "result": "result-a"}))
    recorder.observe(_trace("after_tool_call", "search", {"args": {"q": "b"}, "result": "result-b"}))
    tool_calls, _ = recorder.take()
    assert [(c["args"], c["result"]) for c in tool_calls] == [({"q": "a"}, "result-a"), ({"q": "b"}, "result-b")]
