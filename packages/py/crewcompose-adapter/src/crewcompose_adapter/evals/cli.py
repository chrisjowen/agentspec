"""`crewcompose eval`: run the eval suites an agent or crew file names (EVALS_SPEC.md §8)."""

from __future__ import annotations

import importlib
import importlib.util
import inspect
import json
import os
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any, TextIO

from crewcompose import DirectoryRegistry, RegistryResolver, parse_yaml, registry_chain_from

from .expect import js_number
from .host import reference_host
from .report import failures, junit_xml
from .run import run_evals
from .suite import EvalInputError
from .types import EvalHost

USAGE = """crewcompose eval - run the eval suites an agent or crew file names in `evals` (EVALS_SPEC.md)

Usage:
  crewcompose eval <config.yaml | crew.yaml> [options]

Options:
  --adapter <reference | module>  the harness: the reference adapter on a scripted model (default), or a
                                  module (a dotted name or a .py file) whose eval_host() or host() returns
                                  an eval host (EvalHost(adapter, handlers, tools))
  --case <id>                     run only this case (repeatable)
  --repeat <n>                    attempts per case, over the cases' own repeat
  --model <family>[,<family>...]  model preferences for every case
  --report <file>                 write the eval-report/v1 JSON report
  --junit <file>                  write a JUnit XML report
  --json                          print the JSON report instead of the summary
  --registry <dir>                stub registry directory
  --default-registry <name>       registry for bare references
  --registries <file>             registries file (see crewcompose --help)
  -h, --help                      show this help

Exit status: 0 every case passed, 1 a case failed, 2 usage, input or validation error.
Python runs agent/v1 and crew/v1 subjects; crew/v2 needs the TypeScript runner.
"""

_STRINGS = ("adapter", "case", "repeat", "model", "report", "junit", "registry", "default-registry", "registries")
_BOOLEANS = ("json", "help")


class UsageError(Exception):
    pass


def _parse(argv: list[str]) -> tuple[dict[str, Any], list[str]]:
    """Options and positionals, like node:util parseArgs (strict): `--name value`, `--name=value`, `-h`."""
    values: dict[str, Any] = {"case": []}
    positionals: list[str] = []
    args = iter(argv)
    for arg in args:
        if arg == "--":
            positionals.extend(args)
            break
        if arg == "-h":
            values["help"] = True
            continue
        if not arg.startswith("--") or arg == "-":
            if arg.startswith("-") and arg != "-":
                raise UsageError(f"Unknown option '{arg}'")
            positionals.append(arg)
            continue
        name, has_value, value = arg[2:].partition("=")
        if name in _BOOLEANS:
            if has_value:
                raise UsageError(f"Option '--{name}' does not take an argument")
            values[name] = True
        elif name in _STRINGS:
            if not has_value:
                value = next(args, None)  # type: ignore[assignment]
                if value is None:
                    raise UsageError(f"Option '--{name} <value>' argument missing")
            if name == "case":
                values["case"].append(value)
            else:
                values[name] = value
        else:
            raise UsageError(f"Unknown option '--{name}'")
    return values, positionals


def _registry_from(values: dict[str, Any]) -> RegistryResolver | None:
    if values.get("registries") is not None:
        path = values["registries"]
        try:
            parsed = parse_yaml(Path(path).read_text(encoding="utf-8"))
        except OSError as error:
            raise UsageError(f"cannot read {path}: {error.strerror or error}") from None
        if parsed.diagnostics:
            raise UsageError(f"{path}: {parsed.diagnostics[0].message}")
        try:
            return registry_chain_from(parsed.value, base_dir=os.path.dirname(os.path.abspath(path)))
        except (TypeError, ValueError) as error:
            raise UsageError(f"{path}: {error}") from None
    if values.get("registry") is None:
        return None
    if not os.path.exists(values["registry"]):
        raise UsageError(f"registry directory {values['registry']} does not exist")
    return DirectoryRegistry(os.path.abspath(values["registry"]), default_registry=values.get("default-registry"))


def _import(adapter: str) -> Any:
    if adapter.endswith(".py") or adapter.startswith((".", "/")):
        spec = importlib.util.spec_from_file_location(
            f"crewcompose_eval_host_{Path(adapter).stem}", Path(adapter).resolve()
        )
        if spec is None or spec.loader is None:
            raise ImportError(f"no Python module at {adapter}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module
    return importlib.import_module(adapter)


async def host_from(adapter: str | None) -> EvalHost:
    """The eval host an `--adapter` names: the built-in reference host, or a module's `eval_host`
    (or `host`): an EvalHost, or a function (sync or async) returning one."""
    if adapter is None or adapter == "reference":
        return reference_host()
    try:
        module = _import(adapter)
    except Exception as error:
        raise UsageError(f"cannot load the eval host {adapter}: {error}") from None
    exported = getattr(module, "eval_host", None) or getattr(module, "host", None)
    host = exported() if callable(exported) and not isinstance(exported, EvalHost) else exported
    if inspect.isawaitable(host):
        host = await host
    if isinstance(host, dict) and "adapter" in host:
        host = EvalHost(**host)
    if not isinstance(host, EvalHost):
        raise UsageError(
            f"{adapter} does not export an eval host (eval_host or host() returning EvalHost(adapter, handlers, tools))"
        )
    return host


def _progress(case: dict[str, Any], out: TextIO) -> None:
    attempts = case["attempts"]
    tally = f"{sum(1 for a in attempts if a['passed'])}/{len(attempts)}"
    needed = f", {js_number(case['pass_rate'])} needed" if case["pass_rate"] < 1 else ""
    out.write(f"{'ok' if case['passed'] else 'FAIL'} {case['id']} ({tally} attempts passed{needed})\n")
    for a in attempts:
        if a["passed"]:
            continue
        if a.get("error"):
            out.write(f"  attempt {a['attempt']}: {a['error']}\n")
        for line in [
            *failures(a["expectations"]),
            *(f"over {limit}" for limit in (a.get("limits") or {}).get("exceeded", [])),
        ]:
            out.write(f"  attempt {a['attempt']}: {line}\n")


def _repeat(value: str | None) -> int | None:
    if value is None:
        return None
    try:
        number = float(value)
    except ValueError:
        number = float("nan")
    if not number.is_integer() or not 1 <= number <= 100:
        raise UsageError("--repeat must be a whole number from 1 to 100")
    return int(number)


async def eval_main(argv: list[str], out: TextIO | None = None, err: TextIO | None = None) -> int:
    """`crewcompose eval`: run the suites, print a summary, write the reports and return the exit status."""
    out = out or sys.stdout
    err = err or sys.stderr
    try:
        values, positionals = _parse(list(argv))
    except UsageError as error:
        err.write(f"{error}\n\n{USAGE}")
        return 2
    if values.get("help"):
        out.write(USAGE)
        return 0
    try:
        if len(positionals) != 1:
            raise UsageError("eval takes exactly one agent or crew file")
        repeat = _repeat(values.get("repeat"))
        host = await host_from(values.get("adapter"))
        registry = _registry_from(values)
        model = (
            [m.strip() for m in values["model"].split(",") if m.strip()] if values.get("model") is not None else None
        )
        report = await run_evals(
            positionals[0],
            replace(host, registry=registry) if registry is not None else host,
            cases=values["case"] or None,
            repeat=repeat,
            model=model,
            on_case=None if values.get("json") else lambda c: _progress(c, out),
        )
        text = json.dumps(report, indent=2, ensure_ascii=False) + "\n"
        if values.get("report"):
            Path(values["report"]).write_text(text, encoding="utf-8")
        if values.get("junit"):
            Path(values["junit"]).write_text(junit_xml(report), encoding="utf-8")
        summary = report["summary"]
        if values.get("json"):
            out.write(text)
        else:
            out.write(
                f"{summary['passed']}/{summary['cases']} cases passed on {report['adapter']} ({summary['attempts']} attempts)\n"
            )
        return 0 if summary["failed"] == 0 else 1
    except (UsageError, EvalInputError) as error:
        err.write(f"crewcompose eval: {error}\n")
        return 2
