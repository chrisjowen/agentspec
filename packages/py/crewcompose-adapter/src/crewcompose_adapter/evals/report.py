"""Reports of an eval run besides the JSON one: the failure lines and JUnit XML (EVALS_SPEC.md §7)."""

from __future__ import annotations

from typing import Any

from .expect import js_number


def _escape(text: str) -> str:
    return "".join({"<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;"}.get(ch, ch) for ch in text)


def failures(expectations: list[dict[str, Any]]) -> list[str]:
    """The messages of every failed expectation."""
    return [
        f"expect[{e['index']}] {e['kind']}: {e.get('message') or 'failed'}" for e in expectations if not e["passed"]
    ]


def _seconds(attempts: list[dict[str, Any]]) -> float:
    return sum(a["duration_ms"] for a in attempts) / 1000


def junit_xml(report: dict[str, Any]) -> str:
    """A JUnit XML report: one `testsuite` per eval document and one `testcase` per case, failed
    with the messages of its failing attempts."""
    suites: dict[str, list[dict[str, Any]]] = {}
    for c in report["cases"]:
        suites.setdefault(c["suite"], []).append(c)
    name = _escape(report["subject"]["name"])
    summary = report["summary"]
    lines = ['<?xml version="1.0" encoding="UTF-8"?>']
    lines.append(
        f'<testsuites name="{name}" tests="{summary["cases"]}" failures="{summary["failed"]}" '
        f'time="{report["duration_ms"] / 1000:.3f}">'
    )
    for suite, cases in suites.items():
        time = sum(_seconds(c["attempts"]) for c in cases)
        failed = sum(1 for c in cases if not c["passed"])
        lines.append(
            f'  <testsuite name="{_escape(suite)}" tests="{len(cases)}" failures="{failed}" time="{time:.3f}">'
        )
        for c in cases:
            lines.append(
                f'    <testcase classname="{name}" name="{_escape(c["id"])}" time="{_seconds(c["attempts"]):.3f}">'
            )
            if not c["passed"]:
                detail = "\n".join(
                    "\n".join(
                        [
                            f"attempt {a['attempt']}:",
                            *([f"  error: {a['error']}"] if a.get("error") else []),
                            *(f"  {f}" for f in failures(a["expectations"])),
                            *(f"  over {limit}" for limit in (a.get("limits") or {}).get("exceeded", [])),
                        ]
                    )
                    for a in c["attempts"]
                    if not a["passed"]
                )
                passed = sum(1 for a in c["attempts"] if a["passed"])
                message = f"{passed}/{len(c['attempts'])} attempts passed; {js_number(c['pass_rate'])} needed"
                lines.append(f'      <failure message="{_escape(message)}">{_escape(detail)}</failure>')
            lines.append("    </testcase>")
        lines.append("  </testsuite>")
    lines.append("</testsuites>")
    return "\n".join(lines) + "\n"
