"""The kest guard: Kest's Rego and Cedar engines decide, and crewcompose's guard rules (fail closed) hold."""

import sys
from pathlib import Path

import pytest

from crewcompose_kest import Kest, KestEvent, KestNotInstalledError, KestPolicyError, KestSettings
from kest_helpers import make_kest, policy_for


def shell(command: str, session: str = "s1") -> KestEvent:
    return KestEvent("before_tool_call", {"args": {"command": command}}, session, "ops", {"tool": "shell"})


def test_rego_allows_and_denies_with_the_policys_reason(kest: Kest) -> None:
    rule = {"policy": "file:./shell.rego"}
    assert kest.check(shell("ls -la"), rule).verdict == "allow"
    denied = kest.check(shell("rm -rf /"), rule)
    assert denied.verdict == "deny"
    assert denied.reason == "Kest policy file:./shell.rego (rego): rm is not allowed here"


def test_rego_sees_the_lineage_taints(kest: Kest) -> None:
    kest.record(
        KestEvent("after_tool_call", {"result": "page"}, "s1", "ops", {"tool": "fetch"}), {"add_taints": ["internet"]}
    )
    denied = kest.check(shell("ls"), {"policy": "file:./shell.rego"})
    assert denied.verdict == "deny"
    assert denied.reason == "Kest policy file:./shell.rego (rego): tool 'shell' is not allowed"
    # Another session has its own lineage.
    assert kest.check(shell("ls", session="s2"), {"policy": "file:./shell.rego"}).verdict == "allow"


def test_cedar_reads_the_trust_score(kest: Kest) -> None:
    message = KestEvent(
        "before_message",
        {"message": {"content": "deploy", "round": 1.5, "reply_to": None}},
        "run",
        "crew",
        {"from": "lead", "to": "ops"},
    )
    rule = {"policy": "file:./messages.cedar"}
    assert kest.check(message, rule).verdict == "allow"
    kest.record(
        KestEvent("after_tool_call", {"result": "x"}, "run:lead", "lead", {"tool": "fetch"}),
        {"origin": "third_party_api"},
    )
    assert kest.state("run")["trust_score"] == 60
    assert kest.check(message, rule).verdict == "allow"
    kest.record(
        KestEvent("after_tool_call", {"result": "y"}, "run:lead", "lead", {"tool": "fetch"}),
        {"origin": "third_party_api"},
    )
    assert kest.state("run")["trust_score"] == 36
    denied = kest.check(message, rule)
    assert denied.verdict == "deny"
    assert denied.reason == "Kest policy file:./messages.cedar (cedar): message 'ops' is not allowed"


def test_on_deny_ask_turns_a_denial_into_a_question(kest: Kest) -> None:
    outcome = kest.check(shell("rm x"), {"policy": "file:./shell.rego", "on_deny": "ask"})
    assert outcome.verdict == "ask"
    assert outcome.reason is not None and "rm is not allowed here" in outcome.reason


@pytest.mark.parametrize(
    ("rule", "message"),
    [
        ({}, "needs with.policy"),
        ({"policy": "./shell.rego"}, "must be a file: reference"),
        ({"policy": "file:../outside.rego"}, "outside the policy root"),
        ({"policy": "file:./missing.rego"}, "cannot be read"),
        ({"policy": "file:./shell.rego", "engine": "opa"}, "say engine: rego or engine: cedar"),
    ],
)
def test_a_policy_that_cannot_be_used_is_an_error(kest: Kest, rule: dict, message: str) -> None:
    with pytest.raises(KestPolicyError, match=message):
        kest.check(shell("ls"), rule)


def test_a_broken_policy_is_an_error(kest: Kest, policies: Path) -> None:
    (policies / "broken.rego").write_text("package broken\nallow if {\n")
    with pytest.raises(KestPolicyError, match="does not load"):
        kest.check(shell("ls"), {"policy": "file:./broken.rego"})


async def test_through_crewcompose_a_failing_kest_guard_denies(kest: Kest) -> None:
    policy = policy_for(kest, {}, {"before_tool_call": [{"with": {"policy": "file:./missing.rego"}}]})
    decision = await policy.evaluate("before_tool_call", {"args": {"command": "ls"}}, tool="shell")
    assert decision.verdict == "deny"
    assert (
        decision.reason is not None and 'guard "kest" failed' in decision.reason and "cannot be read" in decision.reason
    )


async def test_through_crewcompose_the_guard_allows_denies_and_respects_match(kest: Kest) -> None:
    policy = policy_for(
        kest, {}, {"before_tool_call": [{"match": {"tool": "shell"}, "with": {"policy": "file:./shell.rego"}}]}
    )
    assert (await policy.evaluate("before_tool_call", {"args": {"command": "ls"}}, tool="shell")).verdict == "allow"
    denied = await policy.evaluate("before_tool_call", {"args": {"command": "rm -rf /"}}, tool="shell")
    assert (denied.verdict, denied.reason) == ("deny", "Kest policy file:./shell.rego (rego): rm is not allowed here")
    # The entry matches only `shell`.
    assert (
        await policy.evaluate("before_tool_call", {"args": {"command": "rm -rf /"}}, tool="other")
    ).verdict == "allow"


def test_without_kest_the_handlers_say_how_to_install_it(monkeypatch: pytest.MonkeyPatch, policies: Path) -> None:
    for name in [m for m in sys.modules if m == "kest" or m.startswith("kest.")]:
        monkeypatch.delitem(sys.modules, name)
    monkeypatch.setitem(sys.modules, "kest", None)
    with pytest.raises(KestNotInstalledError) as raised:
        Kest(KestSettings(), root=policies)
    message = str(raised.value)
    assert "PolyForm Shield 1.0.0" in message
    assert 'pip install "crewcompose-kest[kest]"' in message


def test_without_the_engines_extra_the_guard_says_which_to_install(
    monkeypatch: pytest.MonkeyPatch, policies: Path
) -> None:
    kest = make_kest(policies)
    monkeypatch.setitem(sys.modules, "regopy", None)
    with pytest.raises(KestNotInstalledError, match=r'pip install "kest\[rego\]"'):
        kest.check(shell("ls"), {"policy": "file:./shell.rego"})


def test_the_context_has_kests_shape(kest: Kest) -> None:
    context = kest.context(shell("ls"), "shell")
    assert context["subject"] == {
        "workload": "spiffe://test/agents",
        "user": "",
        "agent": "ops",
        "task": "s1",
        "trust_score": 100,
        "taints": [],
    }
    assert context["object"] == {
        "id": "shell",
        "kind": "tool",
        "tool": "shell",
        "attributes": {"args": {"command": "ls"}},
    }
    assert context["environment"]["is_root"] is True
    assert context["environment"]["policy_names"] == ["shell"]
    assert (context["principal"], context["trust_score"]) == ("spiffe://test/agents", 100)


def test_the_rego_engine_keeps_a_bounded_decision_cache(kest: Kest) -> None:
    for n in range(1100):
        kest.check(shell(f"echo {n}"), {"policy": "file:./shell.rego"})
    (policy,) = kest._policies.values()
    assert len(policy.engine.cache._entries) == 1024
