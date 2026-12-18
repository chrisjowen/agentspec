"""The sidecar: the kest handlers over local HTTP, as the TypeScript adapters call them."""

import json
import threading
import urllib.request
from collections.abc import Iterator
from urllib.error import HTTPError

import pytest

from crewcompose_kest import Kest, KestServer, KestSettings
from crewcompose_kest.sidecar import main


@pytest.fixture
def server(kest: Kest) -> Iterator[KestServer]:
    server = KestServer(kest, port=0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server
    server.shutdown()
    server.server_close()


def call(server: KestServer, path: str, body: dict | None = None) -> tuple[int, dict]:
    request = urllib.request.Request(
        server.url + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
        method="POST" if body is not None else "GET",
    )
    try:
        with urllib.request.urlopen(request) as response:
            return response.status, json.loads(response.read())
    except HTTPError as error:
        return error.code, json.loads(error.read())


def ts_event(name: str, **fields) -> dict:
    """An event as the TypeScript adapter's PolicyEvent serialises it."""
    return {"name": name, "data": {}, "session": {"id": "run:ops", "agent": "ops", "params": {}}, **fields}


def test_health(server: KestServer) -> None:
    assert call(server, "/healthz") == (200, {"ok": True, "principal": "spiffe://test/agents", "kest": "0.3.0"})


def test_guard_hook_and_lineage(server: KestServer) -> None:
    allowed = ts_event("before_tool_call", tool="shell", data={"args": {"command": "ls"}})
    assert call(server, "/v1/guard", {"event": allowed, "config": {"policy": "file:./shell.rego"}}) == (
        200,
        {"verdict": "allow"},
    )
    denied = ts_event("before_tool_call", tool="shell", data={"args": {"command": "rm -rf /"}})
    assert call(server, "/v1/guard", {"event": denied, "config": {"policy": "file:./shell.rego"}}) == (
        200,
        {"verdict": "deny", "reason": "Kest policy file:./shell.rego (rego): rm is not allowed here"},
    )
    status, recorded = call(
        server, "/v1/hook", {"event": {**allowed, "name": "after_tool_call", "verdict": "allow"}, "config": {}}
    )
    assert status == 200 and recorded["entry"].count(".") == 2
    status, lineage = call(server, "/v1/lineage/run")
    assert (status, lineage["entries"], lineage["chain_tip"]) == (200, [recorded["entry"]], recorded["chain_tip"])
    assert call(server, "/v1/lineage/run/verify") == (200, {"ok": True, "entries": 1})
    status, packed = call(server, "/v1/lineage/run/baggage")
    assert status == 200 and packed["header"].startswith("kest.passport=")
    assert call(server, "/v1/lineage/elsewhere/adopt", {"baggage": packed["baggage"]}) == (200, {"entries": 1})


def test_a_bad_policy_is_a_400(server: KestServer) -> None:
    status, body = call(
        server,
        "/v1/guard",
        {"event": ts_event("before_tool_call", tool="shell"), "config": {"policy": "file:./nope.rego"}},
    )
    assert status == 400 and "cannot be read" in body["error"]
    assert call(server, "/v1/guard", {"config": {}})[0] == 400
    assert call(server, "/v1/nothing")[0] == 404


def test_gate_denies_or_passes_on(server: KestServer) -> None:
    # The Cedar policy forbids resource "ops" once trust is under 50; a gate's resource is its name.
    request = {"id": "ship/T-1/ops/1", "workflow": "ship", "key": "T-1", "gate": "ops", "question": "go?", "passed": []}
    context = {"policy": "file:./messages.cedar"}
    assert call(server, "/v1/gate", {"request": {**request, "context": context}, "config": {}})[1]["verdict"] == "ask"
    assert (
        call(server, "/v1/gate", {"request": {**request, "context": {**context, "on_allow": "approve"}}, "config": {}})[
            1
        ]["verdict"]
        == "approve"
    )
    # A command of the same workflow instance read the internet: the instance's lineage now has trust 10.
    command = ts_event(
        "after_command", command="curl https://example.com", workflow="ship", data={"key": "T-1"}, verdict="allow"
    )
    assert call(server, "/v1/hook", {"event": command, "config": {"origin": "internet"}})[0] == 200
    status, decision = call(server, "/v1/gate", {"request": {**request, "context": context}, "config": {}})
    assert (status, decision) == (
        200,
        {"verdict": "deny", "reason": "Kest policy file:./messages.cedar (cedar): gate 'ops' is not allowed"},
    )


def test_the_cli_refuses_a_bad_setup(tmp_path, capsys) -> None:
    (tmp_path / "kest.yaml").write_text("kest: { trust: { initial: 900 } }\n")
    assert main(["serve", "--settings", str(tmp_path / "kest.yaml")]) == 2
    assert "invalid kest block" in capsys.readouterr().err


def test_settings_reach_the_sidecar(policies) -> None:
    kest = Kest(KestSettings(principal="spiffe://test/sidecar"), root=policies)
    server = KestServer(kest, port=0)
    try:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        assert call(server, "/v1/public-key")[1]["principal"] == "spiffe://test/sidecar"
    finally:
        server.shutdown()
        server.server_close()
