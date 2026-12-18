"""Port of test/cli.test.ts."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass

from helpers import ROOT

REGISTRY = ["--registry", "registry", "--default-registry", "crewcompose"]


@dataclass
class Run:
    status: int
    stdout: str
    stderr: str


def cli(*args: str) -> Run:
    result = subprocess.run(
        [sys.executable, "-m", "crewcompose", *args], cwd=ROOT, capture_output=True, encoding="utf-8"
    )
    return Run(result.returncode, result.stdout, result.stderr)


def test_validates_the_examples() -> None:
    run = cli(
        "validate",
        "examples/minimal/config.yaml",
        "examples/persona/config.yaml",
        *REGISTRY,
        "--handlers",
        "examples/handlers.yaml",
    )
    assert run.status == 0, run.stdout + run.stderr
    assert re.search(r"^ok examples/minimal/config.yaml$", run.stdout, re.M)
    assert "note:" not in run.stdout


def test_exits_1_with_file_line_diagnostics_for_an_invalid_file(temp_dir) -> None:
    d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nprompt: hi\npersona: { name: x }\n"})
    run = cli("validate", str(d / "config.yaml"))
    assert run.status == 1
    assert re.search(r"config\.yaml:4:10: error \[unknown-key\] /persona:", run.stdout)
    assert re.search(r"note: handler names were not checked", run.stdout)


def test_prints_json_with_json() -> None:
    run = cli("validate", "examples/minimal/config.yaml", "--json")
    assert run.status == 0
    [result] = json.loads(run.stdout)
    assert result["valid"] is True
    assert list(result) == ["file", "valid", "diagnostics", "extensions", "handlersChecked", "declarations"]


def test_secrets_prints_the_effective_set_for_a_valid_file() -> None:
    run = cli("secrets", "examples/support-desk/config.yaml", *REGISTRY, "--handlers", "examples/handlers.yaml")
    assert run.status == 0, run.stdout
    assert re.search(r"secrets:\n {2}SENTRY_DSN {2}optional {2}used by handlers\.audit-log", run.stdout)
    assert re.search(
        r"environment:\n {2}ORDERS_API_URL {2}default \"https://orders\.example\.com\" {2}used by tools\.lookup_order, tools\.refund_order",
        run.stdout,
    )

    json_run = cli(
        "secrets", "examples/support-desk/config.yaml", *REGISTRY, "--handlers", "examples/handlers.yaml", "--json"
    )
    assert json_run.status == 0
    found = json.loads(json_run.stdout)
    assert found["declared"] is True
    assert found["secrets"]["SENTRY_DSN"] == {"optional": True, "users": ["handlers.audit-log"]}
    assert found["environment"]["ORDERS_API_URL"] == {
        "optional": True,
        "users": ["tools.lookup_order", "tools.refund_order"],
        "default": "https://orders.example.com",
    }
    assert found["diagnostics"] == []


def test_secrets_fails_the_same_way_validate_does_on_the_same_file(temp_dir) -> None:
    d = temp_dir(
        {
            "config.yaml": "\n".join(
                [
                    "spec: agent/v1",
                    "name: a",
                    "prompt: hi",
                    "mcp:",
                    "  github:",
                    "    url: https://mcp.example.com/github",
                    "    headers:",
                    "      Authorization: Bearer ${secret:GITHUB_TOKEN}",
                    "secrets:",
                    "  OTHER:",
                    "    description: unused",
                    "",
                ]
            )
        }
    )
    config = str(d / "config.yaml")

    validated = cli("validate", config)
    assert validated.status == 1
    assert re.search(r"\[undeclared-secret\].*GITHUB_TOKEN", validated.stdout)
    assert re.search(r"\[unused-secret\].*OTHER", validated.stdout)

    secrets = cli("secrets", config)
    assert secrets.status == 1, secrets.stdout
    assert re.search(r"\[undeclared-secret\].*GITHUB_TOKEN", secrets.stdout)
    assert re.search(r"\[unused-secret\].*OTHER", secrets.stdout)


def test_exits_2_on_usage_errors() -> None:
    assert cli().status == 2
    assert cli("frobnicate").status == 2
    assert cli("validate").status == 2
    assert cli("validate", "does/not/exist.yaml").status == 2
    assert cli("validate", "examples/minimal/config.yaml", "--registry", "nope").status == 2
    assert cli("validate", "examples/minimal/config.yaml", "--bogus").status == 2
    assert cli("validate", "examples/minimal/config.yaml", "--default-registry", "x").status == 2
    assert cli("lock", "examples/minimal/config.yaml", "--check", "--update").status == 2
    assert cli("--help").status == 0


def test_writes_a_lock_and_checks_it(tmp_path) -> None:
    d = tmp_path / "reviewer"
    shutil.copytree(ROOT / "examples/reviewer", d)
    (d / "config.lock").write_text('{"lockVersion": 1, "spec": "agent/v1", "references": {}}\n')
    config = str(d / "config.yaml")

    assert cli("lock", config, *REGISTRY, "--check").status == 1
    written = cli("lock", config, *REGISTRY)
    assert written.status == 0, written.stderr
    assert (d / "config.lock").read_bytes() == (ROOT / "examples/reviewer/config.lock").read_bytes()
    assert cli("lock", config, *REGISTRY, "--check").status == 0

    (d / "prompts/reviewer.md").write_text("changed")
    stale = cli("lock", config, *REGISTRY, "--check")
    assert stale.status == 1
    assert "out of date" in stale.stderr


def test_refuses_to_lock_an_invalid_config(temp_dir) -> None:
    d = temp_dir({"config.yaml": "spec: agent/v1\nname: a\nprompt: hi\nskills: [file:../x]\n"})
    run = cli("lock", str(d / "config.yaml"))
    assert run.status == 1
    assert "file-escape" in run.stderr


def test_locks_through_a_registries_file_and_rejects_a_literal_token(temp_dir) -> None:
    fixture = ROOT / "conformance" / "registry"
    d = temp_dir({"agent.yaml": (fixture / "agent.yaml").read_text(encoding="utf-8")})
    registries = d / "registries.yaml"
    registries.write_text(
        f"registries:\n  remote: {{ dir: {json.dumps(str(fixture / 'parts'))} }}\n"
        f"  local: {{ dir: {json.dumps(str(fixture / 'local'))} }}\n"
    )
    run = cli("lock", str(d / "agent.yaml"), "--registries", str(registries))
    assert run.status == 0, run.stderr
    assert (d / "agent.lock").read_text(encoding="utf-8") == (fixture / "agent.lock").read_text(encoding="utf-8")

    assert cli("lock", str(d / "agent.yaml"), "--registries", str(registries), "--registry", "registry").status == 2
    registries.write_text('registries:\n  remote: { url: "https://registry.example", token: "abc" }\n')
    literal = cli("lock", str(d / "agent.yaml"), "--registries", str(registries))
    assert literal.status == 2
    assert "never written literally" in literal.stderr
