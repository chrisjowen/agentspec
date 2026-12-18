"""Catalogue metadata (SPEC.md §3.1): SPDX, icons, localised strings and starter prompts."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from crewcompose import (
    MAX_ICON_BYTES,
    create_lock,
    icon_problem,
    is_spdx_expression,
    unsafe_svg,
    validate_agent,
    validate_crew,
)
from helpers import at, codes

SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16


def agent_meta(metadata: dict[str, Any], **extra: Any) -> dict[str, Any]:
    return {"spec": "agent/v1", "name": "support-desk", "prompt": "Help.", "metadata": metadata, **extra}


def test_accepts_full_metadata_on_an_agent(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"icon.svg": SVG})
    doc = agent_meta(
        {
            "title": {"en": "Support Desk", "fr": "Service client"},
            "owner": {"name": "Acme Support Tools", "url": "https://acme.example/support"},
            "license": "Apache-2.0 OR MIT",
            "tags": ["support", "refunds"],
            "icon": "file:./icon.svg",
            "links": {"repository": "https://github.com/acme/agents", "support": "mailto:help@acme.example"},
            "maturity": "beta",
            "starter_prompts": [
                {"id": "where-is-my-order", "label": "Where is my order?", "prompt": "Where is order 123?"},
                {"label": "Damaged", "prompt": "It arrived broken.", "params": {"store": "Acme"}},
            ],
        },
        params={"store": {"type": "string"}},
    )
    result = validate_agent(doc, base_dir=d)
    assert result.diagnostics == []


@pytest.mark.parametrize(
    "expression",
    [
        "MIT",
        "Apache-2.0 OR MIT",
        "GPL-2.0-only WITH Classpath-exception-2.0",
        "LicenseRef-Acme",
        "(MIT AND BSD-3-Clause)",
        "GPL-2.0+",
    ],
)
def test_accepts_spdx_expressions(expression: str) -> None:
    assert is_spdx_expression(expression)


@pytest.mark.parametrize(
    "expression", ["", "MIT OR", "AND MIT", "(MIT", "MIT WITH", "MIT/Apache", "MIT and Apache-2.0"]
)
def test_rejects_non_spdx_expressions(expression: str) -> None:
    assert not is_spdx_expression(expression)


def test_reports_a_bad_license() -> None:
    result = validate_agent(agent_meta({"license": "MIT/Apache"}))
    assert codes(result) == ["metadata-license"]
    assert at(result, "metadata-license") == ["/metadata/license"]


@pytest.mark.parametrize(
    ("svg", "problem"),
    [
        ("<html></html>", "is not an SVG document"),
        ("<svg><script>alert(1)</script></svg>", "contains a <script>"),
        ("<svg><foreignObject/></svg>", "contains a <foreignObject>"),
        ("<!DOCTYPE svg><svg></svg>", "declares a DOCTYPE or ENTITY"),
        ('<svg onload="x()"></svg>', "has an event handler attribute (on…=)"),
        ("<svg><a href='javascript:x'/></svg>", "contains a javascript: URL"),
        ("<svg><style>@import 'x.css';</style></svg>", "contains an @import"),
        (
            '<svg><use href="https://x.example/a.svg#b"/></svg>',
            'references something outside the document (href="https://x.example/a.svg#b")',
        ),
        ('<svg><rect fill="url(http://x/y)"/></svg>', "references something outside the document (url(http://x/y))"),
    ],
)
def test_finds_unsafe_svgs(svg: str, problem: str) -> None:
    assert unsafe_svg(svg) == problem


def test_accepts_fragment_references_in_an_svg() -> None:
    assert unsafe_svg('<svg><use href="#a"/><rect fill="url(#g)"/></svg>') is None


def test_checks_icon_type_and_size() -> None:
    assert icon_problem("icon.png", PNG) is None
    assert icon_problem("icon.png", b"GIF89a") == "is named .png but is not a PNG image"
    assert icon_problem("icon.gif", b"GIF89a") == "must be a .png or .svg file"
    assert icon_problem("icon.png", PNG + b"\x00" * MAX_ICON_BYTES).startswith("is ")


def test_reports_an_unsafe_svg_and_a_fake_png_icon(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"icon.svg": "<svg><script>alert(1)</script></svg>", "icon.png": "not a png"})
    svg = validate_agent(agent_meta({"icon": "file:./icon.svg"}), base_dir=d)
    assert [(x.code, x.pointer, x.message) for x in svg.diagnostics] == [
        ("metadata-icon", "/metadata/icon", "file:./icon.svg is not a safe SVG: it contains a <script>")
    ]
    png = validate_agent(agent_meta({"icon": "file:./icon.png"}), base_dir=d)
    assert [(x.code, x.message) for x in png.diagnostics] == [
        ("metadata-icon", "file:./icon.png is named .png but is not a PNG image")
    ]


def test_reports_a_missing_or_escaping_icon_as_a_reference(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir()
    assert at(validate_agent(agent_meta({"icon": "file:./icon.svg"}), base_dir=d), "file-not-found") == [
        "/metadata/icon"
    ]
    assert at(validate_agent(agent_meta({"icon": "file:../icon.svg"}), base_dir=d), "file-escape") == ["/metadata/icon"]


def test_does_not_treat_an_https_icon_as_a_reference(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir()
    result = validate_agent(agent_meta({"icon": "https://acme.example/icon.png"}), base_dir=d)
    assert result.diagnostics == []
    assert create_lock(agent_meta({"icon": "https://acme.example/icon.png"}), base_dir=d).lock.references == {}


def test_reports_a_localised_string_without_the_default_locale() -> None:
    result = validate_agent(
        agent_meta(
            {
                "default_locale": "fr",
                "title": {"en": "Support Desk"},
                "starter_prompts": [{"label": {"fr": "Commande"}, "prompt": {"en": "Where is it?"}}],
            }
        )
    )
    assert [(d.code, d.pointer, d.message) for d in result.diagnostics] == [
        (
            "metadata-locale",
            "/metadata/starter_prompts/0/prompt",
            'a localised string must include the default locale "fr"',
        ),
        ("metadata-locale", "/metadata/title", 'a localised string must include the default locale "fr"'),
    ]


def test_reports_unknown_and_ill_typed_starter_params() -> None:
    result = validate_agent(
        agent_meta(
            {
                "starter_prompts": [
                    {"label": "A", "prompt": "a", "params": {"shop": "Acme"}},
                    {"label": "B", "prompt": "b", "params": {"store": 3}},
                ]
            },
            params={"store": {"type": "string"}},
        )
    )
    assert [(d.code, d.pointer, d.message) for d in result.diagnostics] == [
        ("metadata-params", "/metadata/starter_prompts/0/params/shop", 'unknown param "shop"'),
        ("metadata-params", "/metadata/starter_prompts/1/params/store", 'param "store" must be string'),
    ]


def test_reports_a_repeated_starter_prompt_id() -> None:
    starter = {"id": "go", "label": "Go", "prompt": "Go."}
    result = validate_agent(agent_meta({"starter_prompts": [starter, starter]}))
    assert at(result, "schema") == ["/metadata/starter_prompts/1/id"]


def test_reports_starter_params_on_a_crew(temp_dir: Callable[..., Path]) -> None:
    d = temp_dir({"a.yaml": "spec: agent/v1\nname: a\nprompt: A.\n"})
    doc = {
        "spec": "crew/v1",
        "name": "test-crew",
        "pattern": "orchestrator@1",
        "members": {"a": {"agent": "file:./a.yaml"}},
        "orchestrator": {"lead": "a"},
        "metadata": {"license": "MIT", "starter_prompts": [{"label": "A", "prompt": "a", "params": {"x": 1}}]},
    }
    result = validate_crew(doc, base_dir=d)
    assert [(x.code, x.pointer, x.message) for x in result.diagnostics if x.code.startswith("metadata")] == [
        (
            "metadata-params",
            "/metadata/starter_prompts/0/params/x",
            "a crew/v1 file has no params, so its starter prompts take none",
        )
    ]
