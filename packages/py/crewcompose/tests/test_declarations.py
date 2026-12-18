"""Port of test/declarations.test.ts."""

from __future__ import annotations

import re
import subprocess
import sys

from crewcompose import validate_agent
from helpers import ROOT, agent, at

GITHUB = {"url": "https://mcp.example.com/github", "headers": {"Authorization": "Bearer ${secret:GITHUB_TOKEN}"}}
REFUND = {"type": "function", "description": "Refund an order."}


def _secrets(result) -> dict:
    return {k: v.to_json() for k, v in result.declarations.secrets.items()}


def test_derives_the_set_from_placeholders_when_undeclared() -> None:
    result = validate_agent(agent(mcp={"github": GITHUB}))
    assert result.valid
    assert result.declarations.to_json() == {
        "declared": False,
        "secrets": {"GITHUB_TOKEN": {"optional": False, "users": ["mcp.github"]}},
        "environment": {},
    }


def test_accepts_a_complete_declaration() -> None:
    result = validate_agent(
        agent(
            mcp={"github": GITHUB},
            tools={"refund_order": REFUND},
            secrets={
                "GITHUB_TOKEN": {"description": "Reads issues."},
                "STRIPE_API_KEY": {"description": "Issues refunds.", "used_by": ["tools.refund_order"]},
                "SENTRY_DSN": {"description": "Error reporting.", "optional": True, "used_by": ["tools.refund_order"]},
            },
        )
    )
    assert result.diagnostics == []
    assert _secrets(result) == {
        "GITHUB_TOKEN": {"optional": False, "users": ["mcp.github"]},
        "STRIPE_API_KEY": {"optional": False, "users": ["tools.refund_order"], "used_by": ["tools.refund_order"]},
        "SENTRY_DSN": {"optional": True, "users": ["tools.refund_order"], "used_by": ["tools.refund_order"]},
    }


def test_rejects_a_placeholder_the_declaration_leaves_out() -> None:
    result = validate_agent(
        agent(mcp={"github": GITHUB}, secrets={"OTHER": {"description": "x", "used_by": ["mcp.github"]}})
    )
    assert at(result, "undeclared-secret") == ["/mcp/github/headers/Authorization"]


def test_rejects_a_declared_secret_nothing_uses() -> None:
    result = validate_agent(agent(secrets={"LONELY": {"description": "Nobody needs me."}}))
    assert at(result, "unused-secret") == ["/secrets/LONELY"]


def test_rejects_bad_used_by() -> None:
    result = validate_agent(
        agent(mcp={"github": GITHUB}, secrets={"GITHUB_TOKEN": {"description": "x", "used_by": ["tools.nope"]}})
    )
    assert sorted(at(result, "used-by")) == ["/secrets/GITHUB_TOKEN/used_by", "/secrets/GITHUB_TOKEN/used_by/0"]


def test_requires_the_secrets_a_catalogued_handler_needs() -> None:
    handlers = {"audit-log": {"kinds": ["hook"], "secrets": ["SENTRY_DSN"]}}
    doc = agent(hooks={"after_tool_call": [{"handler": "audit-log"}]}, secrets={})
    missing = validate_agent(doc, handlers=handlers)  # type: ignore[arg-type]
    assert at(missing, "undeclared-secret") == ["/hooks/after_tool_call/0/handler"]
    declared = validate_agent(
        {**doc, "secrets": {"SENTRY_DSN": {"description": "x", "optional": True}}}, handlers=handlers
    )  # type: ignore[arg-type]
    assert declared.diagnostics == []
    assert _secrets(declared)["SENTRY_DSN"] == {"optional": True, "users": ["handlers.audit-log"]}


def test_environment_once_declared() -> None:
    doc = agent(
        mcp={"docs": {"command": "npx", "env": {"AWS_REGION": "${env:AWS_REGION}"}}},
        environment={"AWS_REGION": {"description": "Docs bucket region.", "default": "eu-west-1"}},
    )
    result = validate_agent(doc)
    assert result.diagnostics == []
    assert result.declarations.to_json()["environment"] == {
        "AWS_REGION": {"default": "eu-west-1", "users": ["mcp.docs"]}
    }


def test_rejects_an_undeclared_env() -> None:
    result = validate_agent(agent(mcp={"docs": {"command": "npx", "env": {"REGION": "${env:AWS_REGION}"}}}))
    assert at(result, "undeclared-environment") == ["/mcp/docs/env/REGION"]


def test_never_lets_a_credential_come_from_env() -> None:
    result = validate_agent(
        agent(
            mcp={"docs": {"command": "npx", "env": {"API_TOKEN": "${env:TOKEN}"}}},
            environment={"TOKEN": {"description": "x"}},
        )
    )
    assert at(result, "invalid-secret-placeholder") == ["/mcp/docs/env/API_TOKEN"]


def test_secrets_cli_prints_a_crews_effective_set(temp_dir) -> None:
    d = temp_dir(
        {
            "crew.yaml": "\n".join(
                [
                    "spec: crew/v1",
                    "name: c",
                    "pattern: committee@1",
                    "members:",
                    "  lead: { agent: file:./lead.yaml }",
                    '  far: { remote: { protocol: http, url: https://far.example, auth: { bearer: "${secret:FAR_TOKEN}" } } }',
                    "committee: { vote: { options: [yes, no] } }",
                ]
            ),
            "lead.yaml": "\n".join(
                [
                    "spec: agent/v1",
                    "name: lead",
                    "prompt: Lead.",
                    "mcp:",
                    '  github: { url: https://mcp.example.com/github, headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" } }',
                    "secrets:",
                    "  GITHUB_TOKEN: { description: Reads issues. }",
                ]
            ),
        }
    )
    run = subprocess.run(
        [
            sys.executable,
            "-m",
            "crewcompose",
            "secrets",
            str(d / "crew.yaml"),
            "--registry",
            "registry",
            "--default-registry",
            "crewcompose",
        ],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
    )
    assert run.returncode == 0, run.stdout + run.stderr
    assert re.search(r"FAR_TOKEN {2}required {2}used by members\.far", run.stdout)
    assert re.search(r"GITHUB_TOKEN {2}required {2}used by members\.lead > mcp\.github", run.stdout)
    assert "note: secrets are undeclared" in run.stdout


def test_validate_says_when_a_file_does_not_declare_its_secrets(temp_dir) -> None:
    d = temp_dir(
        {
            "config.yaml": 'spec: agent/v1\nname: a\nprompt: a\nmcp: { gh: { url: https://mcp.example.com, headers: { Authorization: "Bearer ${secret:GH_TOKEN}" } } }\n'
        }
    )
    run = subprocess.run(
        [sys.executable, "-m", "crewcompose", "validate", str(d / "config.yaml")],
        cwd=ROOT,
        capture_output=True,
        encoding="utf-8",
    )
    assert run.returncode == 0, run.stdout
    assert re.search(
        r"note: .*config\.yaml does not declare its secrets; derived from its placeholders: GH_TOKEN", run.stdout
    )
