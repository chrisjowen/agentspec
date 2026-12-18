"""The kest hook: a signed, verifiable lineage per run, shared by a crew's members and carried as baggage."""

import base64
import hashlib
import json

import pytest
from opentelemetry import baggage, context

from crewcompose_kest import Kest, KestEvent, KestPolicyError, KestSettings, LineageError, TaintRule
from kest_helpers import EXAMPLE, example_crew, policy_for, secrets, write_policies


def payload(jws: str) -> dict:
    part = jws.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def event(name: str, session: str, agent: str, **subject: str) -> KestEvent:
    return KestEvent(name, {"args": {"q": 1}, "result": "done"}, session, agent, subject)


def test_entries_chain_and_verify(kest: Kest) -> None:
    first = kest.record(event("after_tool_call", "run:lead", "lead", tool="fetch"))
    second = kest.record(event("after_message", "run", "crew", **{"from": "ops", "to": "lead"}))
    third = kest.record(event("after_tool_call", "run:ops", "ops", tool="shell"))
    assert kest.lineage("run") == [first, second, third]
    assert payload(first)["parent_ids"] == ["0"]
    assert payload(second)["parent_ids"] == [hashlib.sha256(first.encode()).hexdigest()]
    assert payload(third)["parent_ids"] == [hashlib.sha256(second.encode()).hexdigest()]
    assert kest.verify("run") == 3
    assert payload(third)["labels"]["principal"] == "spiffe://test/agents"
    assert payload(third)["labels"]["agent"] == "ops"
    assert payload(third)["operation"] == "after_tool_call:tool:shell"


def test_a_tampered_entry_fails_verification(kest: Kest) -> None:
    kest.record(event("after_tool_call", "run", "lead", tool="fetch"))
    kest.record(event("after_tool_call", "run", "lead", tool="fetch"))
    header, _body, signature = kest.lineage("run")[0].split(".")
    forged = payload(kest.lineage("run")[0]) | {"trust_score": 100, "taints": []}
    forged_body = base64.urlsafe_b64encode(json.dumps(forged).encode()).decode().rstrip("=")
    kest._lineages["run"].passport.entries[0] = f"{header}.{forged_body}.{signature}"
    with pytest.raises(LineageError):
        kest.verify("run")


def test_entries_out_of_order_fail_verification(kest: Kest) -> None:
    kest.record(event("after_tool_call", "run", "lead", tool="a"))
    kest.record(event("after_tool_call", "run", "lead", tool="b"))
    entries = kest._lineages["run"].passport.entries
    entries.reverse()
    with pytest.raises(LineageError, match="Merkle link broken"):
        kest.verify("run")


def test_another_signer_needs_a_trusted_key(kest: Kest, policies) -> None:
    other = Kest(KestSettings(principal="spiffe://test/remote"), root=policies)
    other.record(event("after_tool_call", "remote-run", "remote", tool="search"))
    kest.adopt("run", other.baggage("remote-run"))
    kest.record(event("after_message", "run", "crew", **{"from": "remote", "to": "lead"}))
    with pytest.raises(LineageError, match="whose key is not trusted"):
        kest.verify("run")
    assert kest.verify("run", trusted={"spiffe://test/remote": other.public_key_pem()}) == 2


def test_the_signing_key_comes_from_the_named_secret(policies) -> None:
    one = Kest(KestSettings(signing_key="KEST_SIGNING_KEY"), root=policies, secrets=secrets)
    two = Kest(KestSettings(signing_key="KEST_SIGNING_KEY"), root=policies, secrets=secrets)
    assert one.public_key_pem() == two.public_key_pem()
    one.record(event("after_tool_call", "run", "a", tool="x"))
    two.adopt("run", one.baggage("run"))
    assert two.verify("run") == 1
    with pytest.raises(KestPolicyError, match="needs secret KEST_SIGNING_KEY"):
        Kest(KestSettings(signing_key="KEST_SIGNING_KEY"), root=policies, secrets=lambda name: None)
    with pytest.raises(KestPolicyError, match="neither PEM nor a 32-byte seed"):
        Kest(KestSettings(signing_key="KEST_SIGNING_KEY"), root=policies, secrets=lambda name: "not a key")


def test_taint_rules_and_origins_attenuate_trust(policies) -> None:
    settings = KestSettings(
        taints=(
            TaintRule({"tool": ("fetch_*",)}, add=("internet",), origin="internet"),
            TaintRule({"tool": ("scrub",)}, remove=("internet",)),
        )
    )
    kest = Kest(settings, root=policies)
    kest.record(event("after_tool_call", "run", "a", tool="lookup"))
    assert (kest.state("run")["trust_score"], kest.state("run")["taints"]) == (100, [])
    entry = kest.record(event("after_tool_call", "run", "a", tool="fetch_page"))
    assert (payload(entry)["trust_score"], payload(entry)["added_taints"]) == (10, ["internet"])
    entry = kest.record(event("after_tool_call", "run", "a", tool="scrub"), {"classification": "sanitizer"})
    assert payload(entry)["classification"] == "sanitizer"
    assert payload(entry)["removed_taints"] == ["internet"]
    # Removing a taint does not restore trust: the weakest link stays.
    assert (kest.state("run")["trust_score"], kest.state("run")["taints"]) == (10, [])
    with pytest.raises(ValueError, match="unknown Kest origin"):
        kest.record(event("after_tool_call", "run", "a", tool="x"), {"origin": "somewhere"})


def test_crew_v2_events_share_a_lineage_per_workflow_instance(kest: Kest) -> None:
    command = KestEvent(
        "after_command",
        {"key": "T-1", "command": "merge"},
        "crew-session",
        "firstmate",
        {"workflow": "ship", "command": "gh pr merge 1"},
    )
    assert command.lineage_key == "ship/T-1"
    assert command.object == ("command", "gh pr merge 1")
    kest.record(command)
    assert kest.state("ship/T-1")["trust_score"] == 100
    assert kest.lineage("crew-session") == []


def test_baggage_round_trips_through_a_w3c_header(kest: Kest, policies) -> None:
    kest.record(
        event("after_tool_call", "run", "lead", tool="fetch"), {"add_taints": ["internet"], "origin": "internet"}
    )
    header = kest.baggage_header("run")
    assert header.startswith("kest.passport=")
    receiver = Kest(KestSettings(principal="spiffe://test/remote"), root=policies)
    assert receiver.adopt("inbound", header) == 1
    assert receiver.state("inbound")["chain_tip"] == kest.state("run")["chain_tip"]
    assert (receiver.state("inbound")["trust_score"], receiver.state("inbound")["taints"]) == (10, ["internet"])
    reply = receiver.record(event("after_turn", "inbound", "remote"))
    assert payload(reply)["parent_ids"] == [kest.state("run")["chain_tip"]]
    assert payload(reply)["taints"] == ["internet"]
    assert receiver.verify("inbound", trusted={kest.principal: kest.public_key_pem()}) == 2


async def test_an_allowed_message_puts_the_lineage_in_otel_baggage(kest: Kest) -> None:
    kest.record(event("after_tool_call", "run:lead", "lead", tool="fetch"))
    policy = policy_for(
        kest, {}, {"before_message": [{"with": {"policy": "file:./messages.cedar"}}]}, session="run", agent="crew"
    )
    token = context.attach(context.get_current())
    try:
        assert (
            await policy.evaluate("before_message", {"message": {"content": "hi"}}, from_="lead", to="ops")
        ).verdict == "allow"
        assert baggage.get_baggage("kest.chain_tip") == kest.state("run")["chain_tip"]
        assert json.loads(str(baggage.get_baggage("kest.passport"))) == kest.lineage("run")
    finally:
        context.detach(token)


async def test_the_example_crew_guards_its_shell_and_signs_one_lineage() -> None:
    kest, crew, lead, operator = example_crew()

    async def shell(command: str):
        return await operator.evaluate("before_tool_call", {"args": {"command": command}}, tool="shell")

    denied = await shell("rm -rf /var/log")
    assert (denied.verdict, denied.reason) == (
        "deny",
        "Kest policy file:../policies/commands.rego (rego): rm -rf /var/log is a risky command",
    )
    assert (await shell("touch /tmp/marker")).verdict == "allow"

    # The lead reads the web: the run is tainted, and the operator may only read from now on.
    await lead.evaluate(
        "after_tool_call",
        {"args": {"url": "https://example.com"}, "result": "<html>", "is_error": False},
        tool="fetch_page",
    )
    assert (
        await crew.evaluate("before_message", {"message": {"content": "check disk"}}, from_="lead", to="operator")
    ).verdict == "allow"
    assert (
        await operator.evaluate(
            "after_tool_call", {"args": {"command": "df -h"}, "result": "ok", "is_error": False}, tool="shell"
        )
    ).verdict == "allow"
    await crew.evaluate(
        "after_message", {"message": {"content": "check disk"}, "reply": "disk is fine"}, from_="operator", to="lead"
    )
    assert (await shell("df -h")).verdict == "allow"
    denied = await shell("touch /tmp/marker")
    assert (
        denied.reason
        == "Kest policy file:../policies/commands.rego (rego): the run has read content from the internet, so only read-only commands may run"
    )

    # Reading the web again brings trust to 1: the crew's Cedar policy stops further work for the operator.
    await lead.evaluate(
        "after_tool_call",
        {"args": {"url": "https://example.org"}, "result": "<html>", "is_error": False},
        tool="fetch_page",
    )
    stopped = await crew.evaluate("before_message", {"message": {"content": "restart it"}}, from_="lead", to="operator")
    assert (stopped.verdict, stopped.reason) == (
        "deny",
        "Kest policy file:./policies/messages.cedar (cedar): message 'operator' is not allowed",
    )

    state = kest.state("run-1")
    assert (state["trust_score"], state["taints"]) == (1, ["internet", "shell_output"])
    assert [payload(e)["labels"]["agent"] for e in state["entries"]] == [
        "ops-lead",
        "ops-operator",
        "kest-crew",
        "ops-lead",
    ]
    assert kest.verify("run-1") == 4
    assert all(payload(e)["labels"]["principal"] == "spiffe://example.org/crews/kest-crew" for e in state["entries"])
    assert all(not p.hook_failures for p in (crew, lead, operator))


def test_bind_resolves_policies_against_the_file_that_names_them(policies) -> None:
    kest = Kest(KestSettings(), root=policies).bind(EXAMPLE / "crew.yaml")
    assert kest._path("file:../policies/commands.rego", "ops-operator") == EXAMPLE / "policies" / "commands.rego"
    assert kest._path("file:./policies/messages.cedar", "kest-crew") == EXAMPLE / "policies" / "messages.cedar"


def test_bind_refuses_an_ambiguous_policy_ref_shared_by_two_agents(tmp_path, policies) -> None:
    """Two members bind the same relative `file:` ref from different directories: an event naming neither
    agent (e.g. a crew/v2 gate) must not silently fall through to `root`, which could pick the wrong file."""
    for member in ("member_a", "member_b"):
        policy_dir = tmp_path / member / "policies"
        policy_dir.mkdir(parents=True)
        write_policies(policy_dir)
        (tmp_path / member / "agent.yaml").write_text(
            f"spec: agent/v1\nname: {member}\nhooks:\n  after_tool_call:\n    - handler: kest\n"
            "      with: { policy: file:./policies/shell.rego }\n"
        )
    (tmp_path / "crew.yaml").write_text(
        "spec: crew/v1\nname: crew\nmembers:\n"
        "  a: { agent: file:./member_a/agent.yaml }\n"
        "  b: { agent: file:./member_b/agent.yaml }\n"
    )
    kest = Kest(KestSettings(), root=policies).bind(tmp_path / "crew.yaml")
    with pytest.raises(KestPolicyError, match="ambiguous"):
        kest._path("file:./policies/shell.rego", "crew")


def test_an_auto_identity_signs_verifiable_entries(policies) -> None:
    kest = Kest(KestSettings(source="auto"), root=policies)
    kest.record(event("after_tool_call", "run", "a", tool="x"))
    assert kest.verify("run") == 1
    assert kest.public_key_pem() is not None
