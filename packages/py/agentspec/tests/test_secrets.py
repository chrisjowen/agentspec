"""Port of test/secrets.test.ts."""

from __future__ import annotations

import pytest

from agentspec import find_secrets, validate_agent
from helpers import agent, at

# Built by concatenation so that the source holds no credential-shaped literal.
FAKE = {
    "anthropic": "sk-" + "ant-" + "x" * 30,
    "openai": "sk-" + "proj-" + "y" * 30,
    "github": "gh" + "p_" + "z" * 36,
    "aws": "AK" + "IA" + "ABCDEFGHIJKLMNOP",
    "slack": "xo" + "xb-" + "1234567890-abcdef",
    "key": "-----BEGIN " + "RSA PRIV" + "ATE KEY-----",
    "url": "postgres://" + "admin:hunter2" + "@db.example.com/app",
}

TOKEN_NAME = "GITHUB" + "_TOKEN"


def remote(headers: dict[str, str]) -> dict:
    return agent(mcp={"gh": {"url": "https://mcp.example.com", "headers": headers}})


def local(env: dict[str, str]) -> dict:
    return agent(mcp={"fs": {"command": "npx", "env": env}})


@pytest.mark.parametrize(("name", "value"), FAKE.items(), ids=FAKE.keys())
def test_finds_a_literal_secret_anywhere_in_the_document(name: str, value: str) -> None:
    findings = find_secrets(agent(description=f"uses {value} for access"))
    assert [(f.code, f.pointer) for f in findings] == [("literal-secret", "/description")]
    assert value not in findings[0].message, "the message must not echo the secret"


def test_finds_a_literal_credential_in_a_sensitive_header() -> None:
    result = validate_agent(remote({"Authorization": "Bearer abc123"}))
    assert at(result, "literal-secret") == ["/mcp/gh/headers/Authorization"]


def test_finds_a_literal_credential_in_a_sensitive_env_value() -> None:
    result = validate_agent(local({"API_KEY": "abc123", TOKEN_NAME: "abc", "DB_PASSWORD": "p"}))
    assert sorted(at(result, "literal-secret")) == [
        "/mcp/fs/env/API_KEY",
        "/mcp/fs/env/DB_PASSWORD",
        f"/mcp/fs/env/{TOKEN_NAME}",
    ]


def test_accepts_placeholders_with_or_without_an_auth_scheme() -> None:
    result = validate_agent(
        agent(
            mcp={
                "gh": {
                    "url": "https://mcp.example.com",
                    "headers": {"Authorization": "Bearer ${secret:" + TOKEN_NAME + "}", "X-Api-Key": "${secret:KEY_1}"},
                },
                "fs": {"command": "npx", "env": {"API_KEY": "${secret:FS_KEY}", "LOG_LEVEL": "warn", "AUTHOR": "me"}},
            }
        )
    )
    assert result.diagnostics == []


def test_rejects_a_malformed_secret_placeholder_anywhere() -> None:
    result = validate_agent(agent(prompt="Token is ${secret:lower-case}."))
    assert at(result, "invalid-secret-placeholder") == ["/prompt"]


def test_rejects_environment_style_placeholders_in_headers_and_env() -> None:
    result = validate_agent(local({"TOKEN": "${" + TOKEN_NAME + "}"}))
    assert at(result, "invalid-secret-placeholder") == ["/mcp/fs/env/TOKEN"]


def test_checks_extension_blocks_as_well() -> None:
    findings = find_secrets({**agent(), "persona": {"greeting": f"my key is {FAKE['github']}"}})
    assert [f.pointer for f in findings] == ["/persona/greeting"]


def test_dollar_anchors_do_not_match_before_a_trailing_newline() -> None:
    # JavaScript's `$` matches only at the end of input; "auth\n" is not an "auth" key.
    result = validate_agent(local({"auth\n": "x", "auth": "x"}))
    assert at(result, "literal-secret") == ["/mcp/fs/env/auth"]
