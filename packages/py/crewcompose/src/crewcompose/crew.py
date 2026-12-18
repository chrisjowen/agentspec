"""Validate crew/v1 documents."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal, TypeAlias, get_args

from jsonschema.protocols import Validator

from ._jsregex import js_regex
from .content import content_file
from .declarations import check_declarations
from .diagnostics import Diagnostic, DiagnosticCode, sort_diagnostics
from .evals import bad_evals_pointers, beside_diagnostics
from .extension_manifest import _decode, _pretty_yaml_error
from .handlers import HandlerCatalog, handler_with_validator
from .limits import check_limit_overrides
from .locations import (
    CREW_EVENTS,
    CREW_KEYS,
    ReferenceSite,
    crew_reference_sites,
    handler_sites,
    is_object,
    pointer,
    suggest,
)
from .lock import Lock, resolve_pinned
from .nested import nested_site, nested_specs, pointer_values
from .reference import (
    FileReference,
    ParseReferenceOptions,
    Reference,
    ReferenceParseError,
    RegistryReference,
    parse_reference,
)
from .resolver import RegistryResolver, Resolved, ResolveError
from .schemas import SchemaCompileError, compile_foreign_schema, crew_validator, pattern_validator, validate_issues
from .secrets import find_secrets
from .validate import ValidationResult
from .workspace import override_diagnostics
from .yaml_load import parse_yaml

CrewCapability: TypeAlias = Literal[
    "native_subagents", "parallel_sessions", "structured_output", "streaming", "cost_reporting"
]

#: The crew capabilities a pattern can require of its members.
CREW_CAPABILITIES: tuple[CrewCapability, ...] = get_args(CrewCapability)

#: The kinds of `outcome.by`; `judge` stands for `judge:<member>`.
OutcomeKind: TypeAlias = Literal["lead", "answer", "vote", "last", "judge"]


@dataclass(frozen=True, slots=True)
class PatternInfo:
    """A crew's pattern that resolved and loaded: its pattern/v1 manifest, read."""

    ref: str
    id: str
    version: str
    #: The top-level crew key the pattern owns.
    block: str
    required: bool
    #: Block fields (names, or JSON Pointers with `*`) whose values name members.
    member_fields: list[str]
    requires: list[CrewCapability]
    #: Supported `outcome.by` kinds; the first is the default.
    outcomes: list[OutcomeKind]
    events: list[str]
    #: JSON Schema of the block.
    schema: Any
    description: str | None = None
    #: JSON Pointers (with `*`) into the block where a nested pattern may be written (composition).
    pattern_fields: list[str] = field(default_factory=list)

    def to_json(self) -> dict[str, Any]:
        """The JSON shape the TypeScript validator prints (description last, and only when set)."""
        out: dict[str, Any] = {
            "ref": self.ref,
            "id": self.id,
            "version": self.version,
            "block": self.block,
            "required": self.required,
            "memberFields": self.member_fields,
            "patternFields": self.pattern_fields,
            "requires": self.requires,
            "outcomes": self.outcomes,
            "events": self.events,
            "schema": self.schema,
        }
        if self.description is not None:
            out["description"] = self.description
        return out


_CREW_KEYS = frozenset(CREW_KEYS)
#: Message parties that are not members: the coordinator and the user.
_RESERVED_MEMBERS = ("coordinator", "user")
_PATTERN_MANIFESTS = ("pattern.yaml", "pattern.yml", "pattern.json")
_OUTCOME_BY = js_regex(r"^(lead|answer|vote|last|judge:.+)$")
_PATTERN_REFERENCE = ParseReferenceOptions(kind="pattern", allow_bare=True)


def validate_crew(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
    evals_lock: Lock | None = None,
    ignore_evals: bool = False,
) -> ValidationResult:
    """Validate a parsed crew/v1 document (options as for validate_agent)."""
    diagnostics: list[Diagnostic] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        diagnostics.append(Diagnostic(code, ptr, message))

    nested: dict[str, PatternInfo] = {}

    def result(pattern: PatternInfo | None = None) -> ValidationResult:
        ordered = sort_diagnostics(diagnostics)
        return ValidationResult(
            valid=len(ordered) == 0,
            diagnostics=ordered,
            extensions=[],
            handlers_checked=handlers is not None,
            pattern=pattern,
            nested=nested or None,
        )

    if not is_object(doc):
        add("schema", "", "a crew file must be a mapping")
        return result()

    # References: syntax, kind, and file: containment.
    bad_references: set[str] = set()
    references: list[tuple[str, Reference]] = []
    for site in crew_reference_sites(doc):
        if not isinstance(site.raw, str):
            continue
        try:
            references.append((site.pointer, site.parse()))
        except ReferenceParseError as error:
            add(error.code, site.pointer, error.message)
            bad_references.add(site.pointer)
    bad_references.update(bad_evals_pointers(doc))
    if base_dir is not None:
        for ptr, ref in references:
            if not isinstance(ref, FileReference) or ptr == "/pattern":
                continue
            try:
                resolve_pinned(ref, base_dir=base_dir, lock=lock, pin_files=True)
            except ResolveError as error:
                code: DiagnosticCode = (
                    "file-escape"
                    if error.code == "file-escape"
                    else "integrity-mismatch"
                    if error.code == "integrity-mismatch"
                    else "file-not-found"
                )
                add(code, ptr, error.message)

    # Core schema.
    for issue in validate_issues(crew_validator, doc):
        if issue.pointer in bad_references:
            continue
        # Unknown top-level keys are reported below, once the pattern's block is known.
        if issue.keyword == "additionalProperties" and issue.pointer.rfind("/") == 0:
            continue
        add("schema", issue.pointer, issue.message)

    # Members: a local agent file or a remote agent, never both; remote agents are not changed.
    members: list[str] = list(doc["members"]) if is_object(doc.get("members")) else []
    if is_object(doc.get("members")):
        for name, member in doc["members"].items():
            if name in _RESERVED_MEMBERS:
                add(
                    "schema",
                    pointer(["members", name]),
                    f'"{name}" is reserved for the {name} side of crew messages; name the member something else',
                )
            if not is_object(member):
                continue
            if "agent" in member and "remote" in member:
                add("schema", pointer(["members", name]), "set either agent or remote, not both")
            elif "remote" in member:
                if "params" in member:
                    add(
                        "member-override",
                        pointer(["members", name, "params"]),
                        "a remote member takes no params; its owner configures it",
                    )
                if is_object(member.get("overrides")) and "prompt_append" in member["overrides"]:
                    add(
                        "member-override",
                        pointer(["members", name, "overrides", "prompt_append"]),
                        "overrides never change a remote agent; only visibility applies to a remote member",
                    )
                if is_object(member.get("overrides")) and "limits" in member["overrides"]:
                    add(
                        "member-override",
                        pointer(["members", name, "overrides", "limits"]),
                        "overrides never change a remote agent; only visibility applies to a remote member",
                    )

    # Pattern.
    pattern: PatternInfo | None = None
    block_validator: Validator | None = None
    pattern_ref = next((ref for ptr, ref in references if ptr == "/pattern"), None)
    if pattern_ref is not None:
        loaded = _load_pattern(pattern_ref, base_dir, registry, lock)
        if isinstance(loaded, _PatternFailure):
            add(loaded.code, "/pattern", loaded.message)
        elif loaded.block in _CREW_KEYS:
            add("pattern-invalid", "/pattern", f'{pattern_ref.raw} claims "{loaded.block}", which is a core crew key')
        else:
            try:
                block_validator = compile_foreign_schema(loaded.schema)
                pattern = loaded
            except SchemaCompileError as error:
                add(
                    "pattern-invalid",
                    "/pattern",
                    f'{pattern_ref.raw}: the schema for "{loaded.block}" does not compile: {error}',
                )

    # Unknown top-level keys.
    owned = [pattern.block] if pattern is not None else []
    for key in doc:
        if key in _CREW_KEYS or key in owned:
            continue
        hint = suggest(key, [*CREW_KEYS, *owned])
        add(
            "unknown-key",
            pointer([key]),
            f'unknown top-level key "{key}"'
            + (f' (did you mean "{hint}"?)' if hint else "; only the crew's pattern can add a top-level key"),
        )

    # The pattern's block and the members it names.
    def check_member(ptr: str, name: Any, what: str) -> None:
        if not isinstance(name, str) or name in members:
            return
        hint = suggest(name, members)
        add(
            "unknown-member",
            ptr,
            f'{what} "{name}" is not a member of this crew' + (f' (did you mean "{hint}"?)' if hint else ""),
        )

    def check_block(info: PatternInfo, validator: Validator, container: dict[str, Any], at: str) -> None:
        block_at = at + pointer([info.block])
        if info.block not in container:
            if info.required:
                add("pattern-block", at, f'{info.ref} needs a "{info.block}" block')
            return
        block = container[info.block]
        for issue in validate_issues(validator, block):
            add("pattern-block", block_at + issue.pointer, f"{issue.message} (schema from {info.ref})")
        for field_name in info.member_fields:
            for found, value in pointer_values(block, field_name if field_name.startswith("/") else f"/{field_name}"):
                if isinstance(value, str):
                    check_member(block_at + found, value, "member")
                elif isinstance(value, list):
                    for i, v in enumerate(value):
                        check_member(f"{block_at}{found}/{i}", v, "member")
        for inner in nested_specs(info.pattern_fields, block, block_at):
            check_nested(inner.spec, inner.pointer)

    # A nested pattern (composition): its reference, its keys, then its block like the crew's own.
    def check_nested(spec: dict[str, Any], at: str) -> None:
        raw = spec.get("pattern")
        try:
            ref = parse_reference(raw if isinstance(raw, str) else "", _PATTERN_REFERENCE)
        except ReferenceParseError as error:
            add(error.code, f"{at}/pattern", error.message)
            return
        loaded = _load_pattern(ref, base_dir, registry, lock)
        if isinstance(loaded, _PatternFailure):
            add(loaded.code, f"{at}/pattern", loaded.message)
            return
        try:
            validator = compile_foreign_schema(loaded.schema)
        except SchemaCompileError as error:
            add(
                "pattern-invalid",
                f"{at}/pattern",
                f'{ref.raw}: the schema for "{loaded.block}" does not compile: {error}',
            )
            return
        nested[ref.raw] = loaded
        for key in spec:
            if key not in ("pattern", loaded.block):
                add(
                    "unknown-key",
                    at + pointer([key]),
                    f'unknown key "{key}" in a nested {ref.raw}: it takes pattern and {loaded.block}',
                )
        check_block(loaded, validator, spec, at)

    if pattern is not None and block_validator is not None:
        check_block(pattern, block_validator, doc, "")

    # Outcome.
    if is_object(doc.get("outcome")):
        by = doc["outcome"].get("by")
        if isinstance(by, str) and _OUTCOME_BY.search(by):
            kind = "judge" if by.startswith("judge:") else by
            if kind == "judge":
                check_member("/outcome/by", by[len("judge:") :], "judge")
            if pattern is not None and kind not in pattern.outcomes:
                add(
                    "pattern-block",
                    "/outcome/by",
                    f"{pattern.ref} does not support outcome.by {kind} (it supports {', '.join(pattern.outcomes)})",
                )
        check_member("/outcome/report_by", doc["outcome"].get("report_by"), "report_by")

    # Events.
    events: dict[str, None] = dict.fromkeys(
        [
            *CREW_EVENTS,
            *(pattern.events if pattern is not None else []),
            *(e for n in nested.values() for e in n.events),
        ]
    )
    for section in ("hooks", "guards"):
        by_event = doc.get(section)
        if not is_object(by_event):
            continue
        for event in by_event:
            if event in events:
                continue
            hint = suggest(event, events)
            add(
                "unknown-event",
                pointer([section, event]),
                f'unknown crew event "{event}"' + (f' (did you mean "{hint}"?)' if hint else ""),
            )

    # Handlers.
    if handlers is not None:
        _check_handlers(doc, handlers, add)

    # A member's overrides.limits may only tighten its agent's limits.
    check_limit_overrides({"members": doc.get("members")}, add, base_dir, registry, lock)

    # Secrets, declared secrets and environment, and members' workspace overrides.
    for finding in find_secrets(doc):
        add(finding.code, finding.pointer, finding.message)
    diagnostics.extend(beside_diagnostics(doc, base_dir, registry, handlers, lock, evals_lock, ignore_evals))
    declarations, declared = check_declarations(doc, handlers)
    for d in [*declared, *override_diagnostics(doc)]:
        add(d.code, d.pointer, d.message)

    out = result(pattern)
    out.declarations = declarations
    return out


def _check_handlers(doc: Any, handlers: HandlerCatalog, add: Callable[[DiagnosticCode, str, str], None]) -> None:
    for entry in handler_sites(doc):
        handler = handlers.get(entry.handler) if entry.handler in handlers else None
        kind = "hook" if entry.section == "hooks" else "guard"
        if handler is None:
            hint = suggest(entry.handler, handlers.keys())
            add(
                "unknown-handler",
                f"{entry.pointer}/handler",
                f'unknown handler "{entry.handler}"' + (f' (did you mean "{hint}"?)' if hint else ""),
            )
        elif handler.get("kinds") is not None and kind not in handler["kinds"]:
            add(
                "handler-kind",
                f"{entry.pointer}/handler",
                f'"{entry.handler}" is registered for {" and ".join(handler["kinds"])}s only, not {entry.section}',
            )
        else:
            validator = handler_with_validator(handler)
            if validator is not None:
                value = entry.with_ if entry.with_ is not None else {}
                for issue in validate_issues(validator, value):
                    add(
                        "handler-with",
                        f"{entry.pointer}/with{issue.pointer}",
                        f'{issue.message} (schema from handler "{entry.handler}")',
                    )


@dataclass(frozen=True, slots=True)
class _PatternFailure:
    code: DiagnosticCode
    message: str


def _load_pattern(
    ref: Reference,
    base_dir: str | os.PathLike[str] | None,
    registry: RegistryResolver | None,
    lock: Lock | None,
) -> PatternInfo | _PatternFailure:
    try:
        resolved: Resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=lock, pin_files=True)
    except ResolveError as error:
        code: DiagnosticCode = (
            "file-escape"
            if error.code == "file-escape"
            else "integrity-mismatch"
            if error.code == "integrity-mismatch"
            else "pattern-unresolved"
        )
        return _PatternFailure(code, error.message)

    data = next(
        (d for d in (content_file(resolved.content, name) for name in _PATTERN_MANIFESTS) if d is not None), None
    )
    if data is None:
        return _PatternFailure("pattern-invalid", f"{ref.raw} has no {' or '.join(_PATTERN_MANIFESTS)}")
    text = _decode(data)
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        detail = _pretty_yaml_error(text, parsed.diagnostics[0])
        return _PatternFailure("pattern-invalid", f"{ref.raw}: manifest is not valid YAML: {detail}")
    manifest = parsed.value
    issues = validate_issues(pattern_validator, manifest)
    if issues:
        detail = "; ".join(f"{i.pointer or '/'} {i.message}" for i in issues)
        return _PatternFailure("pattern-invalid", f"{ref.raw}: invalid pattern manifest: {detail}")
    if isinstance(ref, RegistryReference) and manifest["id"] != ref.name:
        return _PatternFailure("pattern-invalid", f'{ref.raw} resolved to pattern "{manifest["id"]}", not "{ref.name}"')
    if resolved.version is not None and manifest["version"] != resolved.version:
        return _PatternFailure(
            "pattern-invalid",
            f"{ref.raw} resolved to version {resolved.version} but its manifest says {manifest['version']}",
        )
    return PatternInfo(
        ref=ref.raw,
        id=manifest["id"],
        version=manifest["version"],
        block=manifest["block"],
        required=manifest.get("required", False),
        member_fields=list(manifest.get("member_fields", [])),
        pattern_fields=list(manifest.get("pattern_fields", [])),
        requires=list(manifest.get("requires", [])),
        outcomes=list(manifest.get("outcomes", ["lead", "answer", "vote", "last", "judge"])),
        events=[e["name"] for e in manifest.get("events", [])],
        schema=manifest["schema"],
        description=manifest.get("description"),
    )


def nested_pattern_sites(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    lock: Lock | None = None,
) -> list[ReferenceSite]:
    """The reference sites of the patterns nested in a crew/v1 document's pattern block.

    Found by resolving each pattern's manifest (its `pattern_fields`); patterns that do not resolve are skipped.
    """
    sites: list[ReferenceSite] = []

    def walk(raw: Any, container: dict[str, Any], at: str) -> None:
        try:
            ref = parse_reference(raw if isinstance(raw, str) else "", _PATTERN_REFERENCE)
        except ReferenceParseError:
            return
        loaded = _load_pattern(ref, base_dir, registry, lock)
        if isinstance(loaded, _PatternFailure):
            return
        for inner in nested_specs(loaded.pattern_fields, container.get(loaded.block), at + pointer([loaded.block])):
            sites.append(nested_site(inner))
            walk(inner.spec.get("pattern"), inner.spec, inner.pointer)

    if is_object(doc) and doc.get("spec") == "crew/v1":
        walk(doc.get("pattern"), doc, "")
    return sites
