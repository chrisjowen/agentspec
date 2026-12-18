"""crewcompose - validate agent/v1, crew/v1 and evals/v1 files, resolve their references and run their evals (`python -m crewcompose`)."""

from __future__ import annotations

import asyncio
import importlib
import inspect
import json
import os
import sys
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import TextIO

from .diagnostics import Diagnostic
from .handlers import HandlerCatalog, parse_handler_catalog
from .lock import Lock, create_lock, parse_lock, serialize_lock
from .registry_chain import registry_chain_from
from .resolver import DirectoryRegistry, RegistryResolver
from .secret_set import EffectiveEntry, effective_set
from .validate import ValidationResult, read_text, validate_document, validate_file
from .yaml_load import parse_yaml

USAGE = """crewcompose - validate agent/v1, crew/v1 and evals/v1 files, resolve their references and run their evals

Usage:
  crewcompose validate <config.yaml | crew.yaml | evals.yaml>... [options]
  crewcompose lock <config.yaml | crew.yaml> [options] [--check | --update] [--evals]
  crewcompose eval <config.yaml | crew.yaml> [eval options]   (needs crewcompose-adapter; see crewcompose eval --help)
  crewcompose secrets <config.yaml | crew.yaml> [options]   the secrets and environment to provision

Options:
  --registry <dir>          stub registry directory (<kind>/<registry>/<name>/<version>/)
  --default-registry <name> registry for bare references such as persona@1 or committee@1
  --registries <file>       registries file mapping registry names to directories and remote
                            registries (tokens named as secrets, read from the environment)
  --handlers <file>         handlers/v1 catalogue of the runtime's hook/guard handlers
  --json                    print results as JSON (validate, secrets)
  --check                   fail if the lock file is missing or out of date (lock)
  --update                  re-resolve registry references to the newest matching versions (lock)
  --evals                   lock the file's eval suites into <base>.evals.lock instead of its parts (lock)
  -h, --help                show this help

Exit status: 0 valid, 1 invalid, 2 usage or input error.
"""


class UsageError(Exception):
    pass


class _ArgumentError(Exception):
    pass


@dataclass(slots=True)
class Options:
    registry: str | None = None
    default_registry: str | None = None
    registries: str | None = None
    handlers: str | None = None
    json: bool = False
    check: bool = False
    update: bool = False
    evals: bool = False
    help: bool = False


_STRING_OPTIONS = {
    "registry": "registry",
    "default-registry": "default_registry",
    "registries": "registries",
    "handlers": "handlers",
}
_BOOLEAN_OPTIONS = {"json": "json", "check": "check", "update": "update", "evals": "evals", "help": "help"}


def _parse_args(argv: Sequence[str]) -> tuple[Options, list[str]]:
    """Strict option parsing in the manner of node:util parseArgs (options may follow positionals)."""
    options = Options()
    positionals: list[str] = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        i += 1
        if arg == "--":
            positionals.extend(argv[i:])
            break
        if arg.startswith("--"):
            name, eq, inline = arg[2:].partition("=")
            if name in _STRING_OPTIONS:
                if eq:
                    value = inline
                elif i < len(argv) and not argv[i].startswith("-"):
                    value = argv[i]
                    i += 1
                elif i < len(argv):
                    raise _ArgumentError(
                        f"Option '--{name}' argument is ambiguous.\n"
                        f"Did you forget to specify the option argument for '--{name}'?\n"
                        f"To specify an option argument starting with a dash use '--{name}=-XYZ'."
                    )
                else:
                    raise _ArgumentError(f"Option '--{name} <value>' argument missing")
                setattr(options, _STRING_OPTIONS[name], value)
            elif name in _BOOLEAN_OPTIONS:
                if eq:
                    raise _ArgumentError(f"Option '--{name}' does not take an argument")
                setattr(options, _BOOLEAN_OPTIONS[name], True)
            else:
                raise _ArgumentError(
                    f"Unknown option '--{name}'. To specify a positional argument starting with a '-', "
                    f"place it at the end of the command after '--', as in '-- \"--{name}\""
                )
        elif arg.startswith("-") and arg != "-":
            for short in arg[1:]:
                if short != "h":
                    raise _ArgumentError(
                        f"Unknown option '-{short}'. To specify a positional argument starting with a '-', "
                        f"place it at the end of the command after '--', as in '-- \"-{short}\""
                    )
                options.help = True
        else:
            positionals.append(arg)
    return options, positionals


def _registry_from(options: Options) -> RegistryResolver | None:
    if options.registries is not None:
        if options.registry is not None or options.default_registry is not None:
            raise UsageError(
                "--registries replaces --registry and --default-registry (set `default:` in the registries file)"
            )
        parsed = parse_yaml(_read_text(options.registries))
        if parsed.diagnostics:
            raise UsageError(f"{options.registries}: {parsed.diagnostics[0].message}")
        try:
            return registry_chain_from(parsed.value, base_dir=os.path.dirname(os.path.abspath(options.registries)))
        except (TypeError, ValueError) as error:
            raise UsageError(f"{options.registries}: {error}") from None
    if options.registry is None:
        if options.default_registry is not None:
            raise UsageError("--default-registry needs --registry")
        return None
    root = os.path.abspath(options.registry)
    if not os.path.exists(root):
        raise UsageError(f"registry directory {options.registry} does not exist")
    return DirectoryRegistry(root, default_registry=options.default_registry)


def _handlers_from(options: Options) -> HandlerCatalog | None:
    if options.handlers is None:
        return None
    parsed = parse_yaml(_read_text(options.handlers))
    if parsed.diagnostics:
        raise UsageError(f"{options.handlers}: {parsed.diagnostics[0].message}")
    catalog, issues = parse_handler_catalog(parsed.value)
    if catalog is None:
        detail = "; ".join(f"{i.pointer or '/'} {i.message}" for i in issues)
        raise UsageError(f"{options.handlers}: {detail}")
    return catalog


def _read_text(path: str) -> str:
    try:
        return read_text(path)
    except OSError as error:
        raise UsageError(f"cannot read {path}: {error.strerror or error}") from None


def lock_path_for(config_path: str, evals: bool = False) -> str:
    """The lock file sits next to its file and shares its name: config.yaml locks into config.lock, crew.yaml into crew.lock.

    The eval lock of its `evals` suites is config.evals.lock.
    """
    absolute = os.path.abspath(config_path)
    stem, _ = os.path.splitext(os.path.basename(absolute))
    return os.path.join(os.path.dirname(absolute), f"{stem}{'.evals' if evals else ''}.lock")


def _read_lock(config_path: str, evals: bool = False) -> Lock | None:
    path = lock_path_for(config_path, evals)
    if not os.path.exists(path):
        return None
    try:
        return parse_lock(read_text(path))
    except (OSError, ValueError) as error:
        raise UsageError(f"{path}: {error}") from None


def format_diagnostic(file: str, d: Diagnostic) -> str:
    at = f"{file}:{d.line}:{d.column if d.column is not None else 1}" if d.line is not None else file
    return f"{at}: error [{d.code}] {d.pointer or '/'}: {d.message}"


def _run_validate(files: list[str], options: Options, out: TextIO) -> int:
    if not files:
        raise UsageError("validate needs at least one config file")
    registry = _registry_from(options)
    handlers = _handlers_from(options)
    results: list[tuple[str, ValidationResult]] = []
    for file in files:
        _read_text(file)
        lock, evals_lock = _read_lock(file), _read_lock(file, evals=True)
        results.append((file, validate_file(file, registry, handlers, lock=lock, evals_lock=evals_lock)))

    if options.json:
        payload = [{"file": file, **result.to_json()} for file, result in results]
        out.write(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
    else:
        for file, result in results:
            if result.valid:
                out.write(f"ok {file}\n")
            for d in result.diagnostics:
                out.write(format_diagnostic(file, d) + "\n")
            derived = sorted(result.declarations.secrets) if result.declarations else []
            if result.declarations and not result.declarations.declared and derived:
                out.write(
                    f"note: {file} does not declare its secrets; derived from its placeholders: {', '.join(derived)}\n"
                )
        if handlers is None:
            out.write("note: handler names were not checked; pass --handlers to check them\n")
    return 0 if all(result.valid for _, result in results) else 1


def _run_lock(files: list[str], options: Options, out: TextIO, err: TextIO) -> int:
    if len(files) != 1:
        raise UsageError("lock takes exactly one config file")
    if options.check and options.update:
        raise UsageError("--check and --update cannot be combined")
    file = files[0]
    registry = _registry_from(options)
    previous = _read_lock(file, options.evals)

    parsed = parse_yaml(_read_text(file))
    if parsed.diagnostics:
        for d in parsed.diagnostics:
            err.write(format_diagnostic(file, d) + "\n")
        return 1
    base_dir = os.path.dirname(os.path.abspath(file))
    validation = validate_document(parsed.value, base_dir=base_dir, registry=registry, handlers=_handlers_from(options))
    locked = create_lock(
        parsed.value,
        base_dir=base_dir,
        registry=registry,
        previous=previous,
        update=options.update,
        evals=options.evals,
    )
    problems: list[Diagnostic] = []
    for d in [*validation.diagnostics, *locked.diagnostics]:
        pos = parsed.locate(d.pointer)
        problems.append(replace(d, line=pos[0], column=pos[1]) if pos else d)
    if problems:
        for d in problems:
            err.write(format_diagnostic(file, d) + "\n")
        return 1

    text = serialize_lock(locked.lock)
    lock_path = lock_path_for(file, options.evals)
    if options.check:
        current = read_text(lock_path) if os.path.exists(lock_path) else None
        if current != text:
            state = "missing" if current is None else "out of date"
            err.write(f"{lock_path} is {state}; run crewcompose lock {file}\n")
            return 1
        out.write(f"ok {lock_path}\n")
        return 0
    with open(lock_path, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    out.write(f"wrote {lock_path} ({len(locked.lock.references)} references)\n")
    return 0


def _run_eval(argv: list[str], out: TextIO, err: TextIO) -> int:
    """`crewcompose eval` runs a file's eval suites (EVALS_SPEC.md §8).

    Running agents needs the harness adapter core, so the validator only loads it when asked,
    keeping its own dependencies light.
    """
    try:
        evals = importlib.import_module("crewcompose_adapter.evals")
    except ImportError as error:
        err.write(f"crewcompose: eval needs the crewcompose-adapter package ({error})\n")
        return 2
    status = evals.eval_main(argv, out, err)
    # The adapter core is asyncio-based: accept a coroutine as well as a plain exit status.
    return int(asyncio.run(status) if inspect.iscoroutine(status) else status)


def _format_entries(title: str, entries: dict[str, EffectiveEntry], secret: bool) -> list[str]:
    names = sorted(entries)
    if not names:
        return [f"{title}: none"]
    lines = [f"{title}:"]
    for name in names:
        e = entries[name]
        if secret:
            need = "optional" if e.optional else "required"
        elif e.default is not None:
            need = f"default {json.dumps(e.default, ensure_ascii=False)}"
        else:
            need = "optional" if e.optional else "required"
        used = f"  used by {', '.join(e.users)}" if e.users else ""
        lines.append(f"  {name}  {need}{used}")
    return lines


def _run_secrets(files: list[str], options: Options, out: TextIO) -> int:
    if len(files) != 1:
        raise UsageError("secrets takes exactly one config file")
    file = files[0]
    _read_text(file)
    found = effective_set(
        file, registry=_registry_from(options), handlers=_handlers_from(options), lock=_read_lock(file)
    )
    if options.json:
        out.write(json.dumps({"file": file, **found.to_json()}, indent=2, ensure_ascii=False) + "\n")
    else:
        lines = [
            *_format_entries("secrets", found.secrets, True),
            *_format_entries("environment", found.environment, False),
        ]
        if not found.declared:
            lines.append(
                "note: secrets are undeclared in at least one file; the set above is derived from its placeholders"
            )
        lines.extend(format_diagnostic(file, d) for d in found.diagnostics)
        out.write("\n".join(lines) + "\n")
    return 0 if not found.diagnostics else 1


def run(argv: Sequence[str], out: TextIO | None = None, err: TextIO | None = None) -> int:
    """Run the CLI with explicit arguments and streams; returns the exit status."""
    out = out or sys.stdout
    err = err or sys.stderr
    if argv and argv[0] == "eval":
        return _run_eval(list(argv[1:]), out, err)
    try:
        options, positionals = _parse_args(argv)
    except _ArgumentError as error:
        err.write(f"{error}\n\n{USAGE}")
        return 2
    if options.help or not positionals:
        (out if options.help else err).write(USAGE)
        return 0 if options.help else 2
    command, *files = positionals
    try:
        if command == "validate":
            return _run_validate(files, options, out)
        if command == "lock":
            return _run_lock(files, options, out, err)
        if command == "secrets":
            return _run_secrets(files, options, out)
        raise UsageError(f'unknown command "{command}"')
    except UsageError as error:
        err.write(f"crewcompose: {error}\n")
        return 2


def main(argv: Sequence[str] | None = None) -> int:
    """Console entry point (`crewcompose-py`, `python -m crewcompose`)."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8")
    return run(sys.argv[1:] if argv is None else argv)


if __name__ == "__main__":
    sys.exit(main())
