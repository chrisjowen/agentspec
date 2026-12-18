"""Port of test/secrets.test.ts."""

from __future__ import annotations

import pytest

from crewcompose import find_secrets, validate_agent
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


# Provider settings (memory and knowledge with:).
ENDPOINT = "provider settings must not name an endpoint or connection string; the runtime binds the provider"


def memory(settings: dict) -> dict:
    return agent(memory={"a": {"provider": "mem0", "scope": "user", "with": settings}})


def knowledge(settings: dict) -> dict:
    return agent(knowledge={"k": {"provider": "docket", "with": settings}})


def test_provider_settings_find_a_literal_credential_at_any_depth() -> None:
    result = validate_agent(
        memory(
            {"auth": {"password": "hunter2"}, "options": [{"api_key": "plain-key"}], "tokens": ["abc"], "user": "svc"}
        )
    )
    assert sorted(at(result, "literal-secret")) == [
        "/memory/a/with/auth/password",
        "/memory/a/with/options/0/api_key",
        "/memory/a/with/tokens/0",
    ]
    assert all("hunter2" not in d.message for d in result.diagnostics)


def test_provider_settings_reject_an_endpoint_or_host_key_at_any_depth() -> None:
    result = validate_agent(
        knowledge(
            {
                "index": {"endpoint": "search.internal"},
                "store": {"connection": {"host": "db", "port": 5432}},
                "base_url": "x",
                "dsn": "y",
            }
        )
    )
    assert sorted(at(result, "schema")) == [
        "/knowledge/k/with/base_url",
        "/knowledge/k/with/dsn",
        "/knowledge/k/with/index/endpoint",
        "/knowledge/k/with/store/connection",
    ]
    assert all(d.message == ENDPOINT for d in result.diagnostics if d.code == "schema")


def test_provider_settings_reject_a_connection_string_or_url_under_any_key() -> None:
    result = validate_agent(
        memory(
            {
                "target": "postgres://db.example.com/mem",
                "options": {"cache": ["redis://cache:6379"], "cluster": "mongodb+srv://c.example.net"},
            }
        )
    )
    assert sorted(at(result, "schema")) == [
        "/memory/a/with/options/cache/0",
        "/memory/a/with/options/cluster",
        "/memory/a/with/target",
    ]


def test_provider_settings_reject_an_endpoint_even_when_it_is_a_placeholder() -> None:
    result = validate_agent(memory({"url": "${secret:MEM_URL}"}))
    assert at(result, "schema") == ["/memory/a/with/url"]


def test_provider_settings_allow_nested_placeholders_where_a_credential_would_be() -> None:
    result = validate_agent(
        memory(
            {
                "collection": "memory-desk",
                "auth": {"api_key": "${secret:MEM_KEY}", "authorization": "Bearer ${secret:MEM_TOKEN}"},
                "tags": ["support"],
            }
        )
    )
    assert result.diagnostics == []
    assert validate_agent(knowledge({"space": "support-handbook"})).diagnostics == []


def test_provider_settings_reject_an_environment_style_placeholder_at_any_depth() -> None:
    result = validate_agent(knowledge({"auth": {"token": "${MEM_TOKEN}"}}))
    assert at(result, "invalid-secret-placeholder") == ["/knowledge/k/with/auth/token"]


def test_provider_settings_read_a_declared_environment_value_but_never_as_a_credential() -> None:
    space = {**knowledge({"space": "${env:MEM_SPACE}"}), "environment": {"MEM_SPACE": {"description": "Docket space."}}}
    assert validate_agent(space).diagnostics == []
    token = {
        **memory({"auth": {"token": "${env:MEM_TOKEN}"}}),
        "environment": {"MEM_TOKEN": {"description": "Not a credential."}},
    }
    result = validate_agent(token)
    assert at(result, "invalid-secret-placeholder") == ["/memory/a/with/auth/token"]
    assert at(result, "literal-secret") == []
