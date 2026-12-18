"""Validate agent/v1 documents (and crew/v1 and evals/v1 documents, through validate_document)."""

from __future__ import annotations

import dataclasses
import os
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from jsonschema.protocols import Validator

from .agent_templates import check_agent_templates, has_param_template
from .content import content_file
from .declarations import Declarations, check_declarations
from .diagnostics import Diagnostic, DiagnosticCode, sort_diagnostics
from .evals import bad_evals_pointers, beside_diagnostics, validate_evals
from .handlers import HandlerCatalog, handler_with_validator
from .locations import CORE_EVENTS, CORE_KEYS, handler_sites, is_object, pointer, reference_sites, suggest
from .lock import Lock, resolve_pinned
from .reference import FileReference, Reference, ReferenceParseError, RegistryReference
from .resolver import RegistryResolver, Resolved, ResolveError
from .schemas import (
    SchemaCompileError,
    agent_validator,
    compile_foreign_schema,
    extension_validator,
    validate_issues,
)
from .secrets import find_secrets
from .workspace import egress_diagnostics, workspace_diagnostics
from .yaml_load import parse_yaml

if TYPE_CHECKING:
    from .crew import PatternInfo


@dataclass(frozen=True, slots=True)
class ExtensionInfo:
    """A declared extension that resolved and loaded."""

    ref: str
    id: str
    version: str
    blocks: list[str]
    events: list[str]

    def to_json(self) -> dict[str, Any]:
        return {"ref": self.ref, "id": self.id, "version": self.version, "blocks": self.blocks, "events": self.events}


@dataclass(slots=True)
class ValidationResult:
    valid: bool
    diagnostics: list[Diagnostic]
    extensions: list[ExtensionInfo] = field(default_factory=list)
    #: False when no handler catalogue was supplied, so handler names went unchecked.
    handlers_checked: bool = False
    #: For a crew/v1 document: the pattern, when it resolved and loaded.
    pattern: PatternInfo | None = None
    #: For a crew/v1 document: the patterns nested in its pattern's block (composition), by reference as written.
    nested: dict[str, PatternInfo] | None = None
    #: The secrets and environment values the file needs, declared or derived from its placeholders (§10.1).
    declarations: Declarations | None = None

    def to_json(self) -> dict[str, Any]:
        """The JSON shape the TypeScript validator prints."""
        out: dict[str, Any] = {
            "valid": self.valid,
            "diagnostics": [d.to_json() for d in self.diagnostics],
            "extensions": [e.to_json() for e in self.extensions],
            "handlersChecked": self.handlers_checked,
        }
        if self.pattern is not None:
            out["pattern"] = self.pattern.to_json()
        if self.nested:
            out["nested"] = {ref: info.to_json() for ref, info in self.nested.items()}
        if self.declarations is not None:
            out["declarations"] = self.declarations.to_json()
        return out


_CORE_KEYS = frozenset(CORE_KEYS)
_EXTENSION_MANIFESTS = ("extension.yaml", "extension.yml", "extension.json")


@dataclass(frozen=True, slots=True)
class _BlockValidator:
    key: str
    ext: str
    validator: Validator


def validate_agent(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
    evals_lock: Lock | None = None,
    ignore_evals: bool = False,
) -> ValidationResult:
    """Validate a parsed agent/v1 document.

    * `base_dir`: the config's directory. Needed to check `file:` references exist and stay inside it.
    * `registry`: resolves registry references; needed for any extension that is not a `file:` reference.
    * `handlers`: the handlers the runtime registers. Without it, handler names are not checked.
    * `lock`: the lock file, when one exists: extensions resolve at their locked versions and
      `file:` parts must match their locked hashes.
    * `evals_lock`: the eval lock (`<base>.evals.lock`), when one exists: registry eval suites
      resolve at their locked versions.
    * `ignore_evals`: leave the suites `evals` names unread, as a runtime does (EVALS_SPEC.md §1);
      the references are still checked for syntax.
    """
    diagnostics: list[Diagnostic] = []

    def add(code: DiagnosticCode, ptr: str, message: str) -> None:
        diagnostics.append(Diagnostic(code, ptr, message))

    def result(extensions: list[ExtensionInfo]) -> ValidationResult:
        ordered = sort_diagnostics(diagnostics)
        return ValidationResult(
            valid=len(ordered) == 0, diagnostics=ordered, extensions=extensions, handlers_checked=handlers is not None
        )

    if not is_object(doc):
        add("schema", "", "an agent file must be a mapping")
        return result([])

    # References: syntax, kind, and file: containment.
    bad_references: set[str] = set()
    references: list[tuple[str, Reference]] = []
    for site in reference_sites(doc):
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
            if not isinstance(ref, FileReference) or ptr.startswith("/extensions/"):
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
    for issue in validate_issues(agent_validator, doc):
        if issue.pointer in bad_references:
            continue
        if issue.schema_path.startswith("#/allOf/0/"):
            add("prompt", "", "set either prompt or prompt_ref, not both")
        elif issue.schema_path.startswith("#/allOf/1/"):
            add("prompt", "", "one of prompt or prompt_ref is required")
        elif issue.keyword == "additionalProperties" and issue.pointer.rfind("/") == 0:
            pass  # Unknown top-level keys are reported below, once extensions are known.
        else:
            add("schema", issue.pointer, issue.message)

    # Agent tools: a sub-agent by ref or a remote agent, never both.
    if is_object(doc.get("tools")):
        for name, tool in doc["tools"].items():
            if is_object(tool) and tool.get("type") == "agent" and "ref" in tool and "remote" in tool:
                add("schema", pointer(["tools", name]), "set either ref or remote, not both")

    # Extensions.
    extensions: list[ExtensionInfo] = []
    owners: dict[str, str] = {}
    block_validators: list[_BlockValidator] = []
    events: dict[str, None] = dict.fromkeys(CORE_EVENTS)
    ids: dict[str, str] = {}
    for ptr, ref in references:
        if not ptr.startswith("/extensions/"):
            continue
        loaded = _load_extension(ref, base_dir, registry, lock)
        if isinstance(loaded, _ExtensionFailure):
            add(loaded.code, ptr, loaded.message)
            continue
        manifest, info = loaded
        other = ids.get(info.id)
        if other is not None:
            add("extension-conflict", ptr, f'extension "{info.id}" is declared twice ({other} and {ref.raw})')
            continue
        ids[info.id] = ref.raw
        for key, block in (manifest.get("blocks") or {}).items():
            owner = owners.get(key)
            if key in _CORE_KEYS:
                add("extension-conflict", ptr, f'{ref.raw} claims "{key}", which is a core key')
            elif owner is not None:
                add("extension-conflict", ptr, f'{ref.raw} and {owner} both claim "{key}"')
            else:
                owners[key] = ref.raw
                try:
                    block_validators.append(_BlockValidator(key, ref.raw, compile_foreign_schema(block["schema"])))
                except SchemaCompileError as error:
                    add("extension-invalid", ptr, f'{ref.raw}: the schema for "{key}" does not compile: {error}')
        for event in manifest.get("events") or []:
            events[event["name"]] = None
        extensions.append(info)

    # Unknown top-level keys.
    for key in doc:
        if key in _CORE_KEYS or key in owners:
            continue
        hint = suggest(key, [*CORE_KEYS, *owners])
        add(
            "unknown-key",
            pointer([key]),
            f'unknown top-level key "{key}"'
            + (f' (did you mean "{hint}"?)' if hint else "; only a declared extension can add top-level keys"),
        )

    # Extension blocks.
    for block in block_validators:
        if block.key not in doc:
            continue
        for issue in validate_issues(block.validator, doc[block.key]):
            add("extension-block", pointer([block.key]) + issue.pointer, f"{issue.message} (schema from {block.ext})")

    # Events.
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
                f'unknown event "{event}"' + (f' (did you mean "{hint}"?)' if hint else ""),
            )

    # Handlers.
    if handlers is not None:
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
                # A `with:` that holds {{params...}} is checked once a session renders it.
                validator = None if has_param_template(entry.with_) else handler_with_validator(handler)
                if validator is not None:
                    value = entry.with_ if entry.with_ is not None else {}
                    for issue in validate_issues(validator, value):
                        add(
                            "handler-with",
                            f"{entry.pointer}/with{issue.pointer}",
                            f'{issue.message} (schema from handler "{entry.handler}")',
                        )

    # Templates and when: conditions.
    check_agent_templates(doc, add)

    # Secrets, declared secrets and environment, and the workspace.
    for finding in find_secrets(doc):
        add(finding.code, finding.pointer, finding.message)
    declarations, declared = check_declarations(doc, handlers)
    diagnostics.extend([*declared, *workspace_diagnostics(doc.get("workspace"), ["workspace"]), *egress_diagnostics(doc)])

    diagnostics.extend(beside_diagnostics(doc, base_dir, registry, handlers, lock, evals_lock, ignore_evals))
    out = result(extensions)
    out.declarations = declarations
    return out


@dataclass(frozen=True, slots=True)
class _ExtensionFailure:
    code: DiagnosticCode
    message: str


def _load_extension(
    ref: Reference,
    base_dir: str | os.PathLike[str] | None,
    registry: RegistryResolver | None,
    lock: Lock | None,
) -> tuple[dict[str, Any], ExtensionInfo] | _ExtensionFailure:
    try:
        resolved: Resolved = resolve_pinned(ref, base_dir=base_dir, registry=registry, lock=lock, pin_files=True)
    except ResolveError as error:
        code: DiagnosticCode = (
            "file-escape"
            if error.code == "file-escape"
            else "integrity-mismatch"
            if error.code == "integrity-mismatch"
            else "extension-unresolved"
        )
        return _ExtensionFailure(code, error.message)

    data = next(
        (d for d in (content_file(resolved.content, name) for name in _EXTENSION_MANIFESTS) if d is not None), None
    )
    if data is None:
        return _ExtensionFailure("extension-invalid", f"{ref.raw} has no {' or '.join(_EXTENSION_MANIFESTS)}")
    text = _decode(data)
    parsed = parse_yaml(text)
    if parsed.diagnostics:
        detail = _pretty_yaml_error(text, parsed.diagnostics[0])
        return _ExtensionFailure("extension-invalid", f"{ref.raw}: manifest is not valid YAML: {detail}")
    manifest = parsed.value
    issues = validate_issues(extension_validator, manifest)
    if issues:
        detail = "; ".join(f"{i.pointer or '/'} {i.message}" for i in issues)
        return _ExtensionFailure("extension-invalid", f"{ref.raw}: invalid extension manifest: {detail}")
    if isinstance(ref, RegistryReference) and manifest["id"] != ref.name:
        return _ExtensionFailure(
            "extension-invalid", f'{ref.raw} resolved to extension "{manifest["id"]}", not "{ref.name}"'
        )
    if resolved.version is not None and manifest["version"] != resolved.version:
        return _ExtensionFailure(
            "extension-invalid",
            f"{ref.raw} resolved to version {resolved.version} but its manifest says {manifest['version']}",
        )
    info = ExtensionInfo(
        ref=ref.raw,
        id=manifest["id"],
        version=manifest["version"],
        blocks=list((manifest.get("blocks") or {}).keys()),
        events=[e["name"] for e in manifest.get("events") or []],
    )
    return manifest, info


def _pretty_yaml_error(text: str, d: Diagnostic) -> str:
    """A YAML error as the TypeScript validator's YAML library words it when it throws (prettyErrors)."""
    if d.line is None or d.column is None:
        return d.message
    message = f"{d.message} at line {d.line}, column {d.column}"
    lines = text.split("\n")
    if d.line > len(lines):
        return message
    ci = d.column - 1
    line_str = lines[d.line - 1].rstrip("\r\n")
    if ci >= 60 and len(line_str) > 80:
        trim = min(ci - 39, len(line_str) - 79)
        line_str = "\u2026" + line_str[trim:]
        ci -= trim - 1
    if len(line_str) > 80:
        line_str = line_str[:79] + "\u2026"
    if d.line > 1 and line_str[:ci].strip(" ") == "":
        prev = lines[d.line - 2] + "\n"
        if len(prev) > 80:
            prev = prev[:79] + "\u2026\n"
        line_str = prev + line_str
    if line_str.strip(" ") != "":
        message += f":\n\n{line_str}\n{' ' * ci}^\n"
    return message


def _decode(data: bytes) -> str:
    """TextDecoder().decode: UTF-8 with replacement characters, leading BOM dropped."""
    text = data.decode("utf-8", errors="replace")
    return text[1:] if text.startswith("\ufeff") else text


def read_text(path: str | os.PathLike[str]) -> str:
    """Read a file as UTF-8 the way Node's readFile(path, 'utf8') does (invalid bytes become U+FFFD)."""
    with open(path, "rb") as f:
        return f.read().decode("utf-8", errors="replace")


def validate_document(
    doc: Any,
    base_dir: str | os.PathLike[str] | None = None,
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
    evals_lock: Lock | None = None,
) -> ValidationResult:
    """Validate a parsed agent/v1, crew/v1 or evals/v1 document, by its `spec`.

    crew/v2 (WORKFLOW_SPEC.md) is validated by the TypeScript reference validator only, for now;
    this port refuses it plainly rather than reading it as an agent.
    """
    if is_object(doc) and doc.get("spec") == "evals/v1":
        valid, diagnostics = validate_evals(doc, handlers=handlers)
        return ValidationResult(valid=valid, diagnostics=diagnostics, handlers_checked=handlers is not None)
    if is_object(doc) and doc.get("spec") == "crew/v2":
        message = "crew/v2 is not supported by the Python validator yet; validate it with the TypeScript reference validator (npx agentspec validate)"
        return ValidationResult(
            valid=False,
            diagnostics=[Diagnostic("schema", "/spec", message)],
            extensions=[],
            handlers_checked=handlers is not None,
        )
    if is_object(doc) and doc.get("spec") == "crew/v1":
        from .crew import validate_crew  # crew imports this module

        return validate_crew(doc, base_dir, registry, handlers, lock, evals_lock)
    return validate_agent(doc, base_dir, registry, handlers, lock, evals_lock)


def validate_file(
    path: str | os.PathLike[str],
    registry: RegistryResolver | None = None,
    handlers: HandlerCatalog | None = None,
    lock: Lock | None = None,
    evals_lock: Lock | None = None,
) -> ValidationResult:
    """Validate an agent, crew or evals file on disk (by its `spec`).

    `file:` references resolve from its directory, and diagnostics carry source positions.
    """
    parsed = parse_yaml(read_text(path))
    if parsed.diagnostics:
        return ValidationResult(
            valid=False, diagnostics=parsed.diagnostics, extensions=[], handlers_checked=handlers is not None
        )
    result = validate_document(
        parsed.value,
        base_dir=os.path.dirname(os.path.abspath(path)),
        registry=registry,
        handlers=handlers,
        lock=lock,
        evals_lock=evals_lock,
    )
    located: list[Diagnostic] = []
    for d in result.diagnostics:
        pos = parsed.locate(d.pointer)
        located.append(dataclasses.replace(d, line=pos[0], column=pos[1]) if pos else d)
    result.diagnostics = sort_diagnostics(located)
    return result
