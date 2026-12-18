"""The HTTP registry conformance suite (conformance/registry); port of test/http-registry.test.ts."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import urllib.request
from collections.abc import Iterator
from dataclasses import dataclass

import pytest

from crewcompose import (
    DirectoryRegistry,
    HttpRegistry,
    RegistryChain,
    RegistryReference,
    ResolveError,
    create_lock,
    parse_reference,
    parse_yaml,
    registry_chain_from,
    serialize_lock,
)
from helpers import ROOT

FIXTURE = ROOT / "conformance" / "registry"
TOKEN = "conformance-registry-token"

pytestmark = pytest.mark.skipif(shutil.which("node") is None, reason="the reference registry server needs node")


@dataclass
class Server:
    url: str
    process: subprocess.Popen[str]

    def received(self) -> list[dict]:
        with urllib.request.urlopen(f"{self.url}/_received") as response:
            return json.load(response)


def _start(env: dict[str, str] | None = None) -> Server:
    process = subprocess.Popen(
        ["node", str(ROOT / "conformance" / "fixtures" / "registry-server.mjs"), str(FIXTURE / "parts")],
        env={**os.environ, **(env or {})},
        stdout=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    line = process.stdout.readline()
    match = re.match(r"ready (\S+)", line)
    assert match, f"registry server did not start: {line!r}"
    return Server(match.group(1), process)


@pytest.fixture(scope="module")
def server() -> Iterator[Server]:
    started = _start()
    yield started
    started.process.terminate()
    started.process.wait()


@pytest.fixture(scope="module")
def authed() -> Iterator[Server]:
    started = _start({"REGISTRY_TOKEN": TOKEN})
    yield started
    started.process.terminate()
    started.process.wait()


def ref(raw: str) -> RegistryReference:
    parsed = parse_reference(raw)
    assert isinstance(parsed, RegistryReference), raw
    return parsed


def test_resolves_a_part_to_its_exact_version_canonical_url_and_content(server, tmp_path) -> None:
    resolved = HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("skills://remote/code-review@1.4"))
    assert resolved.version == "1.4.2"
    assert resolved.url == "skills://remote/code-review@1.4.2"
    assert resolved.content.type == "tree"
    assert sorted(resolved.content.files) == ["SKILL.md", "notes/checklist.md"]
    local = DirectoryRegistry(FIXTURE / "parts").resolve(ref("skills://remote/code-review@1.4"))
    assert resolved.integrity == local.integrity


def test_matches_version_constraints(server, tmp_path) -> None:
    r = HttpRegistry(server.url, cache_dir=tmp_path)
    assert r.resolve(ref("skills://remote/code-review")).version == "1.4.2"
    assert r.resolve(ref("skills://remote/code-review@1")).version == "1.4.2"
    assert r.resolve(ref("skills://remote/code-review@1.3")).version == "1.3.0"
    assert r.resolve(ref("skills://remote/code-review@2.0.0-rc.1")).version == "2.0.0-rc.1"
    with pytest.raises(ResolveError, match="available: ") as error:
        r.resolve(ref("skills://remote/code-review@2"))
    assert error.value.code == "not-found"
    with pytest.raises(ResolveError) as error:
        r.resolve(ref("skills://remote/missing@1"))
    assert error.value.code == "not-found"


def test_rejects_content_that_does_not_hash_to_the_index_integrity(server, tmp_path) -> None:
    with pytest.raises(ResolveError, match=r"registry lists sha256-0{64}") as error:
        HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("skills://remote/tampered@1"))
    assert error.value.code == "integrity-mismatch"


def test_serves_a_cached_version_without_downloading_it_again(server, tmp_path) -> None:
    first = HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("skills://remote/code-review@1.4"))
    before = len(server.received())
    again = HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("skills://remote/code-review@1.4"))
    assert [r["path"] for r in server.received()[before:]] == ["/skills/remote/code-review/index.json"]
    assert again.integrity == first.integrity

    # An exact version (what a lock file resolves at) needs no request at all.
    mark = len(server.received())
    exact = HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("skills://remote/code-review@1.4.2"))
    assert len(server.received()) == mark
    assert exact.integrity == first.integrity


def test_shares_its_cache_layout_with_the_typescript_package(server, tmp_path) -> None:
    HttpRegistry(server.url, cache_dir=tmp_path).resolve(ref("prompts://remote/greeting@1"))
    record = json.loads((tmp_path / "prompts" / "remote" / "greeting" / "1.0.0.json").read_text())
    assert sorted(record) == ["files", "integrity", "type"]
    assert record["type"] == "tree"


def test_writes_a_lock_file_byte_identical_to_the_expected_one(server, tmp_path) -> None:
    chain = RegistryChain(
        {"remote": HttpRegistry(server.url, cache_dir=tmp_path), "local": DirectoryRegistry(FIXTURE / "local")}
    )
    doc = parse_yaml((FIXTURE / "agent.yaml").read_text(encoding="utf-8")).value
    result = create_lock(doc, base_dir=FIXTURE, registry=chain)
    assert result.diagnostics == []
    assert serialize_lock(result.lock) == (FIXTURE / "agent.lock").read_text(encoding="utf-8")


def test_sends_the_bearer_token_from_a_secret_and_only_from_a_secret(authed, tmp_path) -> None:
    def secrets(name: str) -> str | None:
        return TOKEN if name == "REMOTE_REGISTRY_TOKEN" else None

    with_token = HttpRegistry(
        authed.url, cache_dir=tmp_path / "a", token_secret="REMOTE_REGISTRY_TOKEN", secrets=secrets
    )
    assert with_token.resolve(ref("prompts://remote/greeting@1")).version == "1.0.0"
    auths = [r["auth"] for r in authed.received()]
    assert auths and all(a == f"Bearer {TOKEN}" for a in auths)

    with pytest.raises(ResolveError, match="401") as error:
        HttpRegistry(authed.url, cache_dir=tmp_path / "b").resolve(ref("prompts://remote/greeting@1"))
    assert error.value.code == "registry-error"
    unset = HttpRegistry(authed.url, cache_dir=tmp_path / "c", token_secret="UNSET_TOKEN", secrets=secrets)
    with pytest.raises(ResolveError, match="UNSET_TOKEN is not set") as error:
        unset.resolve(ref("prompts://remote/greeting@1"))
    assert TOKEN not in str(error.value)
    with pytest.raises(ValueError, match="must not carry credentials"):
        HttpRegistry(authed.url.replace("http://", f"http://user:{TOKEN}@"))
    with pytest.raises(ValueError, match="never written literally"):
        registry_chain_from({"registries": {"remote": {"url": authed.url, "token": TOKEN}}})


def test_rejects_a_registry_the_chain_does_not_know(server, tmp_path) -> None:
    chain = registry_chain_from(
        {"default": "remote", "registries": {"remote": {"url": server.url}}}, cache_dir=tmp_path
    )
    with pytest.raises(ResolveError, match=r'"elsewhere".*configured: remote') as error:
        chain.resolve(ref("skills://elsewhere/code-review@1"))
    assert error.value.code == "unknown-registry"
    bare = parse_reference("code-review@1.3", kind="skills", allow_bare=True)
    assert isinstance(bare, RegistryReference)
    assert chain.resolve(bare).url == "skills://remote/code-review@1.3.0"
    with pytest.raises(ResolveError) as error:
        RegistryChain({}).resolve(bare)
    assert error.value.code == "no-default-registry"


def test_serves_parts_metadata_in_the_reference_registry_servers_index(tmp_path) -> None:
    part = tmp_path / "registry" / "agent" / "acme" / "desk" / "1.0.0"
    part.mkdir(parents=True)
    (part / "config.yaml").write_text(
        "spec: agent/v1\nname: desk\nprompt: hi\nmetadata: { title: Desk, license: MIT, icon: file:./icon.svg }\n"
    )
    (part / "icon.svg").write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
    )
    process = subprocess.Popen(
        ["node", str(ROOT / "conformance" / "fixtures" / "registry-server.mjs"), str(tmp_path / "registry")],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert process.stdout is not None
        line = process.stdout.readline()
        match = re.match(r"ready (\S+)", line)
        assert match, f"registry server did not start: {line!r}"
        versions = HttpRegistry(match.group(1), cache_dir=False).versions(ref("agent://acme/desk"))
        assert versions["1.0.0"].metadata == {"title": "Desk", "license": "MIT", "icon": "icon.svg"}
    finally:
        process.kill()
        process.wait()
