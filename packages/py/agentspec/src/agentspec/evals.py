"""Validate evals/v1 documents (EVALS_SPEC.md §9) and the `evals` field of agent and crew files (§1)."""

from __future__ import annotations

import os
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any, NamedTuple

from .content import content_file
from .diagnostics import Diagnostic, DiagnosticCode, sort_diagnostics
from .handlers import HandlerCatalog, handler_with_validator
from .locations import evals_sites, is_object, pointer, suggest
from .lock import Lock, resolve_pinned
from .metadata import metadata_diagnostics
from .reference import FileReference, ReferenceParseError
from .resolver import RegistryResolver, ResolveError
from .schemas import SchemaCompileError, compile_foreign_schema, validate_evals_schema, validate_issues
from .secrets import find_secrets
from .yaml_load import parse_yaml

_Add = Callable[[DiagnosticCode, str, str], None]

#: Expectation forms only a crew can satisfy.
_CREW_ONLY = ("outcome", "votes", "message_denied", "stages", "bindings")
#: Expectation forms only crew/v2 can satisfy.
_CREW_V2_ONLY = ("stages", "bindings")


class EvalsValidation(NamedTuple):
    valid: bool
    diagnostics: list[Diagnostic]


def _expectations(entries: Any, at: str) -> Iterator[tuple[str, str, Any]]:
    """Every expectation in a list, nested ones (`not`, `all`, `any`) included, as (pointer, kind, value)."""
    if not isinstance(entries, list):
        return
    for i, entry in enumerate(entries):
        yield from _expectation(entry, f"{at}/{i}")


def _expectation(entry: Any, ptr: str) -> Iterator[tuple[str, str, Any]]:
    if not is_object(entry) or not entry:
        return
    kind = next(iter(entry))
    yield ptr, kind, entry[kind]
    if kind == "not":
        yield from _expectation(entry["not"], f"{ptr}/not")
    if kind in ("all", "any"):
        yield from _expectations(entry[kind], f"{ptr}/{kind}")


@dataclass(frozen=True, slots=True)
class _Subject:
    """The names a subject's tools, MCP servers, members, commands, workflows and params go by."""

    spec: Any
    #: None when a tool set adds tools whose names only resolving the set reveals: then any tool may be doubled.
    tools: list[str] | None
    mcp: list[str]
    members: list[str]
    commands: list[str]
    workflows: list[str]
    params: dict[str, Any]
    starters: set[str]


def _subject_names(subject: dict[str, Any]) -> _Subject:
    def keys(value: Any) -> list[str]:
        return list(value) if is_object(value) else []

    tools = list(subject["tools"].items()) if is_object(subject.get("tools")) else []
    metadata = subject.get("metadata")
    starters = metadata.get("starter_prompts") if is_object(metadata) else None
    return _Subject(
        spec=subject.get("spec"),
        tools=None
        if any(is_object(t) and ("use" in t or "ref" in t) for _, t in tools)
        else [name for name, _ in tools],
        mcp=keys(subject.get("mcp")),
        members=keys(subject.get("members")),
        commands=keys(subject.get("commands")),
        workflows=keys(subject.get("workflows")),
        params=subject["params"] if is_object(subject.get("params")) else {},
        starters={s["id"] for s in starters if is_object(s) and isinstance(s.get("id"), str)}
        if isinstance(starters, list)
        else set(),
    )


def validate_evals(doc: Any, handlers: HandlerCatalog | None = None, subject: Any = None) -> EvalsValidation:
    """Validate an evals/v1 document (EVALS_SPEC.md §9).

    * `handlers`: the handlers the runtime registers; judge handlers are checked against it.
    * `subject`: the agent or crew document the suite tests; starters, doubles, params and
      workflows are checked against it.
    """
    diagnostics: list[Diagnostic] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        diagnostics.append(Diagnostic(code, ptr, message))

    def done() -> EvalsValidation:
        ordered = sort_diagnostics(diagnostics)
        return EvalsValidation(len(ordered) == 0, ordered)

    issues = validate_evals_schema(doc)
    if issues:
        for issue in issues:
            if issue.keyword not in ("oneOf", "anyOf", "not"):
                add("schema", issue.pointer, issue.message)
        if not diagnostics:
            add("schema", "", "is not a valid evals/v1 document")
        return done()
    names = _subject_names(subject) if is_object(subject) else None

    ids: set[str] = set()
    for i, case in enumerate(doc["cases"]):
        at = pointer(["cases", i])
        if case["id"] in ids:
            add("schema", f"{at}/id", f'case id "{case["id"]}" is used twice')
        ids.add(case["id"])
        for ptr, kind, value in _expectations(case.get("expect"), f"{at}/expect"):
            if kind == "judge" and handlers is not None and is_object(value):
                _check_judge(value, f"{ptr}/judge", handlers, add)
            if names is not None and names.spec == "agent/v1" and kind in _CREW_ONLY:
                add("schema", ptr, f'"{kind}" needs a crew; this suite tests an agent')
            if names is not None and names.spec == "crew/v1" and kind in _CREW_V2_ONLY:
                add("schema", ptr, f'"{kind}" needs a crew/v2 workflow')
        if names is None:
            continue
        starter = case.get("starter")
        if isinstance(starter, str) and starter not in names.starters:
            add("schema", f"{at}/starter", f'no starter prompt has id "{starter}" in the subject\'s metadata')
        workflow = case.get("workflow")
        if isinstance(workflow, str) and workflow not in names.workflows:
            add("schema", f"{at}/workflow", f'the subject has no workflow "{workflow}"')
        if names.spec == "crew/v2" and "workflow" not in case and len(names.workflows) > 1:
            add("schema", at, "the crew has several workflows; name one with workflow")
        _check_fixtures(case.get("fixtures"), f"{at}/fixtures", names, add)
        _check_params(case.get("params"), f"{at}/params", names.params, add)
    if names is not None:
        _check_fixtures(doc.get("fixtures"), "/fixtures", names, add)
        defaults = doc.get("defaults")
        _check_params(defaults.get("params") if is_object(defaults) else None, "/defaults/params", names.params, add)
    for finding in find_secrets(doc):
        add(finding.code, finding.pointer, finding.message)
    return done()


def _check_judge(judge: dict[str, Any], at: str, catalog: HandlerCatalog, add: _Add) -> None:
    name = str(judge.get("handler"))
    info = catalog.get(name) if name in catalog else None
    if info is None:
        hint = suggest(name, catalog.keys())
        add(
            "unknown-handler",
            f"{at}/handler",
            f'unknown judge handler "{name}"' + (f' (did you mean "{hint}"?)' if hint else ""),
        )
    elif "judge" not in (info["kinds"] if info.get("kinds") is not None else ["hook", "guard"]):
        add("handler-kind", f"{at}/handler", f'"{name}" is not registered as a judge')
    else:
        validator = handler_with_validator(info)
        if validator is not None:
            value = judge["with"] if judge.get("with") is not None else {}
            for issue in validate_issues(validator, value):
                add("handler-with", f"{at}/with{issue.pointer}", f'{issue.message} (schema from judge "{name}")')


def _check_fixtures(fixtures: Any, at: str, subject: _Subject, add: _Add) -> None:
    if not is_object(fixtures):
        return

    def check(section: str, names: list[str] | None, what: str) -> None:
        doubles = fixtures.get(section)
        if not is_object(doubles) or names is None:
            return
        for name in doubles:
            if name not in names:
                add("schema", f"{at}/{section}{pointer([name])}", f'the subject has no {what} "{name}"')

    agent = subject.spec == "agent/v1"
    check("tools", subject.tools if agent else None, "tool")
    check("mcp", subject.mcp if agent else None, "MCP server")
    check("members", [] if agent else subject.members, "member")
    check("commands", subject.commands if subject.spec == "crew/v2" else [], "command")


def _check_params(params: Any, at: str, schemas: dict[str, Any], add: _Add) -> None:
    if not is_object(params):
        return
    for name, value in params.items():
        where = f"{at}{pointer([name])}"
        if name not in schemas:
            add("schema", where, f'the subject has no param "{name}"')
            continue
        try:
            validator = compile_foreign_schema(schemas[name])
        except SchemaCompileError:
            continue
        for issue in validate_issues(validator, value):
            add("schema", where + issue.pointer, f'param "{name}" {issue.message}')


@dataclass(frozen=True, slots=True)
class LoadedSuite:
    """An eval suite a file names, resolved and parsed."""

    ref: str
    pointer: str
    doc: Any


class EvalsFieldResult(NamedTuple):
    diagnostics: list[Diagnostic]
    suites: list[LoadedSuite]


#: The documents a directory eval part may hold, in order of preference.
_SUITE_FILES = ("evals.yaml", "evals.yml", "evals.json")


def evals_field_diagnostics(
    doc: dict[str, Any],
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    evals_lock: Lock | None = None,
) -> EvalsFieldResult:
    """Check a file's `evals` field (EVALS_SPEC.md §1).

    Reference syntax and kind, and each suite that resolves (a `file:` one with a base directory,
    a registry one with a registry) against evals/v1 with the file as its subject. Problems inside
    a suite are `evals-invalid`. `evals_lock` is the eval lock (`<base>.evals.lock`), when one exists.
    """
    diagnostics: list[Diagnostic] = []
    suites: list[LoadedSuite] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        diagnostics.append(Diagnostic(code, ptr, message))

    for site in evals_sites(doc):
        if not isinstance(site.raw, str):
            continue
        try:
            ref = site.parse()
        except ReferenceParseError as error:
            add(error.code, site.pointer, error.message)
            continue
        if (base_dir if isinstance(ref, FileReference) else registry) is None:
            continue
        try:
            resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=evals_lock, pin_files=True)
        except ResolveError as error:
            code: DiagnosticCode = (
                "file-escape"
                if error.code == "file-escape"
                else "integrity-mismatch"
                if error.code == "integrity-mismatch"
                else "file-not-found"
                if isinstance(ref, FileReference)
                else "reference-unresolved"
            )
            add(code, site.pointer, error.message)
            continue
        data = next((d for d in (content_file(resolved.content, name) for name in _SUITE_FILES) if d is not None), None)
        if data is None:
            add("evals-invalid", site.pointer, f"{ref.raw} has no {' or '.join(_SUITE_FILES)}")
            continue
        text = data.decode("utf-8", errors="replace")
        parsed = parse_yaml(text[1:] if text.startswith("﻿") else text)
        if parsed.diagnostics:
            add("evals-invalid", site.pointer, f"{ref.raw}: {parsed.diagnostics[0].message}")
            continue
        for d in validate_evals(parsed.value, handlers=handlers, subject=doc).diagnostics:
            pos = parsed.locate(d.pointer)
            where = f":{pos[0]}:{pos[1]}" if pos else ""
            add("evals-invalid", site.pointer, f"{ref.raw}{where} [{d.code}] {d.pointer or '/'}: {d.message}")
        suites.append(LoadedSuite(ref.raw, site.pointer, parsed.value))
    return EvalsFieldResult(diagnostics, suites)


def bad_evals_pointers(doc: dict[str, Any]) -> list[str]:
    """The `evals` entries that are not well-formed references: their schema errors only repeat the reference diagnostic."""
    bad: list[str] = []
    for site in evals_sites(doc):
        if not isinstance(site.raw, str):
            continue
        try:
            site.parse()
        except ReferenceParseError:
            bad.append(site.pointer)
    return bad


def beside_diagnostics(
    doc: dict[str, Any],
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
    evals_lock: Lock | None = None,
    ignore_evals: bool = False,
) -> list[Diagnostic]:
    """What validating any agent or crew file adds for catalogue metadata (agent/v1 §3.1) and its eval suites (§3.2)."""
    evals = (
        []
        if ignore_evals
        else evals_field_diagnostics(
            doc, base_dir=base_dir, registry=registry, handlers=handlers, evals_lock=evals_lock
        ).diagnostics
    )
    return [*metadata_diagnostics(doc, base_dir=base_dir, lock=lock), *evals]
