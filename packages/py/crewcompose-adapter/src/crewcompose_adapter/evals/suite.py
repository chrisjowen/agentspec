"""Load a subject and the cases of the eval suites its `evals` field names (EVALS_SPEC.md §1, §4, §5)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from crewcompose import (
    Diagnostic,
    FileContent,
    HandlerCatalog,
    Lock,
    RegistryResolver,
    evals_field_diagnostics,
    integrity_of,
    parse_lock,
    parse_yaml,
    validate_document,
)

from ..a2a_card import localize
from .types import EvalCase, Fixtures


class EvalInputError(Exception):
    """The subject or an eval document is invalid, or nothing can run: `crewcompose eval` exits 2."""

    def __init__(self, message: str, diagnostics: list[Diagnostic] | None = None) -> None:
        self.diagnostics = list(diagnostics or [])
        lines = [
            f"  {f'{d.line}:{d.column or 1} ' if d.line is not None else ''}[{d.code}] {d.pointer or '/'}: {d.message}"
            for d in self.diagnostics
        ]
        super().__init__("\n".join([message, *lines]))


@dataclass(slots=True)
class EvalPlan:
    """A subject and its cases, ready to run."""

    path: Path
    doc: dict[str, Any]
    #: The report's `subject`: `{spec, name, version?, path, integrity, lock?}`.
    subject: dict[str, Any]
    cases: list[EvalCase]
    lock: Lock | None = None


def _read_lock(path: Path) -> tuple[Lock, str] | None:
    if not path.exists():
        return None
    data = path.read_bytes()
    try:
        return parse_lock(data.decode("utf-8")), integrity_of(FileContent(data))
    except ValueError as error:
        raise EvalInputError(f"{path}: {error}") from None


def merge_fixtures(suite: Fixtures | None = None, own: Fixtures | None = None) -> Fixtures:
    """Fixtures of a case over its suite's: doubles override by name, `human` and `secrets` whole."""
    suite, own = suite or {}, own or {}
    merged: Fixtures = {}
    for key in ("tools", "members", "commands"):
        if suite.get(key) or own.get(key):
            merged[key] = {**(suite.get(key) or {}), **(own.get(key) or {})}
    if suite.get("mcp") or own.get("mcp"):
        mcp = dict(suite.get("mcp") or {})
        for server, tools in (own.get("mcp") or {}).items():
            mcp[server] = {**(mcp.get(server) or {}), **tools}
        merged["mcp"] = mcp
    for key in ("human", "secrets"):
        value = own.get(key) if own.get(key) is not None else suite.get(key)
        if value is not None:
            merged[key] = value
    return merged


def load_eval_plan(
    path: str | os.PathLike[str], *, registry: RegistryResolver | None = None, handlers: HandlerCatalog | None = None
) -> EvalPlan:
    """Load a subject (an agent/v1 or crew/v1 file) and every case of the eval suites its `evals`
    names, validated (EVALS_SPEC.md §9) and with defaults applied.

    `handlers`: the host's handlers; the subject's and the judges' names are checked against them.
    crew/v2 subjects are refused: the Python runtime does not run crew/v2 yet.
    """
    absolute = Path(path).resolve()
    try:
        data = absolute.read_bytes()
    except OSError as error:
        raise EvalInputError(f"cannot read {path}: {error.strerror or error}") from None
    parsed = parse_yaml(data.decode("utf-8", errors="replace"))
    if parsed.diagnostics:
        raise EvalInputError(f"{path} is not valid YAML", parsed.diagnostics)
    doc = parsed.value
    spec = doc.get("spec") if isinstance(doc, dict) else None
    if spec == "crew/v2":
        raise EvalInputError(
            f"{path} is a crew/v2 file: the Python eval runner runs agent/v1 and crew/v1 subjects (run crew/v2 evals with the TypeScript runner, npx crewcompose eval)"
        )
    if spec not in ("agent/v1", "crew/v1"):
        raise EvalInputError(f"{path} is not an agent/v1 or crew/v1 file")
    base_dir = absolute.parent
    lock = _read_lock(absolute.with_suffix(".lock"))
    evals_lock = _read_lock(absolute.with_suffix(".evals.lock"))
    validation = validate_document(
        doc,
        base_dir=base_dir,
        registry=registry,
        handlers=handlers,
        lock=lock[0] if lock else None,
        evals_lock=evals_lock[0] if evals_lock else None,
    )
    if not validation.valid:
        located = []
        for d in validation.diagnostics:
            pos = parsed.locate(d.pointer)
            located.append(Diagnostic(d.code, d.pointer, d.message, pos[0], pos[1]) if pos else d)
        raise EvalInputError(f"{path} is invalid", located)
    suites = evals_field_diagnostics(
        doc, base_dir=base_dir, registry=registry, handlers=handlers, evals_lock=evals_lock[0] if evals_lock else None
    ).suites
    if not suites:
        raise EvalInputError(f"{path} names no eval suites (evals) that resolve")

    metadata = doc["metadata"] if isinstance(doc.get("metadata"), dict) else {}
    starters = metadata["starter_prompts"] if isinstance(metadata.get("starter_prompts"), list) else []
    default_locale = metadata["default_locale"] if isinstance(metadata.get("default_locale"), str) else "en"
    cases = [_case(suite.ref, suite.doc, c, starters, default_locale) for suite in suites for c in suite.doc["cases"]]
    subject: dict[str, Any] = {"spec": spec, "name": str(doc["name"])}
    if isinstance(doc.get("version"), str):
        subject["version"] = doc["version"]
    subject.update(path=str(path), integrity=integrity_of(FileContent(data)))
    if lock:
        subject["lock"] = lock[1]
    return EvalPlan(absolute, doc, subject, cases, lock[0] if lock else None)


def _case(
    ref: str, suite: dict[str, Any], c: dict[str, Any], starters: list[dict[str, Any]], default_locale: str
) -> EvalCase:
    defaults = suite["defaults"] if isinstance(suite.get("defaults"), dict) else {}
    input = c.get("input")
    params = dict(defaults.get("params") or {})
    if isinstance(c.get("starter"), str):
        starter = next(s for s in starters if s.get("id") == c["starter"])
        input = localize(starter.get("prompt"), default_locale, default_locale)
        params.update(starter.get("params") or {})
    params.update(c.get("params") or {})

    def pick(key: str, default: Any = None) -> Any:
        return c[key] if c.get(key) is not None else defaults.get(key, default)

    return EvalCase(
        suite=ref,
        id=str(c["id"]),
        input=input,
        params=params,
        fixtures=merge_fixtures(suite.get("fixtures"), c.get("fixtures")),
        script=list(c.get("script") or []),
        repeat=int(pick("repeat", 1)),
        pass_rate=pick("pass_rate", 1),
        expect=list(c["expect"]),
        description=c["description"] if isinstance(c.get("description"), str) else None,
        workflow=c["workflow"] if isinstance(c.get("workflow"), str) else None,
        model=pick("model"),
        limits=pick("limits"),
    )
