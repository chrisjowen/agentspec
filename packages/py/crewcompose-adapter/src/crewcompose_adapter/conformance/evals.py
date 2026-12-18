"""The evals/v1 conformance scenarios: subjects and eval suites in `conformance/evals/<nn>-<name>/`,
each with an `expected.yaml` saying what the run reports."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from crewcompose import DirectoryRegistry, parse_yaml

from ..handlers import JudgeRequest
from .crews import REGISTRY_DIR
from .scripted import CONFORMANCE_DIR, _check, _parse

if TYPE_CHECKING:
    # The eval runner imports the reference adapter from this package, so it is imported where used.
    from ..evals.types import EvalHost

#: The subjects the Python runtime cannot run yet.
UNSUPPORTED_SUBJECTS = {"crew/v2": "the Python runtime does not run crew/v2 yet"}


def eval_scenario_dirs(directory: Path | None = None) -> list[Path]:
    """The eval scenario directories (conformance/evals/<nn>-<name>), in order."""
    root = directory or CONFORMANCE_DIR / "evals"
    return sorted(p for p in root.iterdir() if (p / "expected.yaml").exists())


def _boom(_request: JudgeRequest, _config: dict[str, Any]) -> Any:
    raise RuntimeError("judge exploded")


def eval_conformance_host() -> EvalHost:
    """The host every eval runner provides for the scenarios: the reference adapter on a scripted
    model, the sample handlers plus `boom-judge` (a judge that always raises), and the
    repository's sample registry for crew patterns."""
    from ..evals.host import reference_host

    host = reference_host()
    assert host.handlers is not None
    host.handlers.judge("boom-judge", _boom)
    host.registry = DirectoryRegistry(REGISTRY_DIR, default_registry="crewcompose")
    return host


def _expected(directory: Path) -> dict[str, Any]:
    file = directory / "expected.yaml"
    return _parse(file, file.read_text(encoding="utf-8"))


def unsupported_reason(directory: Path) -> str | None:
    """Why the Python runtime cannot run a scenario's subject, or None when it can."""
    subject = parse_yaml((directory / _expected(directory)["subject"]).read_text(encoding="utf-8")).value
    return UNSUPPORTED_SUBJECTS.get(subject.get("spec")) if isinstance(subject, dict) else None


async def run_eval_scenario(directory: Path, host: EvalHost | None = None) -> None:
    """Run one eval scenario, raising AssertionError on any mismatch with its expected.yaml."""
    from ..evals.run import run_evals
    from ..evals.suite import EvalInputError

    host = host or eval_conformance_host()
    expected = _expected(directory)
    path = directory / expected["subject"]
    if expected.get("error") == "input":
        try:
            await run_evals(path, host)
        except EvalInputError:
            return
        raise AssertionError(f"{directory.name}: expected an EvalInputError, but the run went ahead")
    report = await run_evals(path, host)
    want_cases: dict[str, Any] = expected.get("cases") or {}
    for case_id, want in want_cases.items():
        got = next((c for c in report["cases"] if c["id"] == case_id), None)
        _check(got is not None, f"case {case_id} was not reported")
        assert got is not None
        first = got["attempts"][0]
        detail = f"\nexpectations: {first['expectations']}\nerror: {first.get('error')}\nresult: {first['result']}"
        if "attempts" in want:
            _check(
                len(got["attempts"]) == want["attempts"],
                f"{case_id}: {len(got['attempts'])} attempts, expected {want['attempts']}",
            )
        if "expectations" in want:
            passed = [e["passed"] for e in first["expectations"]]
            _check(
                passed == want["expectations"],
                f"{case_id}: expectations {passed}, expected {want['expectations']}{detail}",
            )
        if "exceeded" in want:
            exceeded = [e.split(" ")[0] for e in (first.get("limits") or {}).get("exceeded", [])]
            _check(exceeded == want["exceeded"], f"{case_id}: exceeded caps {exceeded}, expected {want['exceeded']}")
        _check(got["passed"] == want["passed"], f"{case_id}: passed {got['passed']}, expected {want['passed']}{detail}")
    reported = sorted(c["id"] for c in report["cases"])
    _check(reported == sorted(want_cases), f"the cases reported were {reported}, expected {sorted(want_cases)}")


def eval_conformance_test(
    host: Callable[[], EvalHost] | None = None, *, skip: dict[str, str] | None = None, directory: Path | None = None
) -> Callable[..., Any]:
    """A pytest test, parametrized over every eval scenario. Assign it to a `test_*` name.

    `host` builds the eval host (default: `eval_conformance_host`); a host of your own should
    register `boom-judge` and the repository registry like it. Scenarios whose subject the Python
    runtime cannot run (crew/v2) are skipped with the reason.
    """
    import pytest

    params = []
    for scenario in eval_scenario_dirs(directory):
        reason = (skip or {}).get(scenario.name) or unsupported_reason(scenario)
        params.append(
            pytest.param(scenario, id=scenario.name, marks=[pytest.mark.skip(reason=reason)] if reason else [])
        )

    @pytest.mark.parametrize("scenario", params)
    async def test(scenario: Path) -> None:
        await run_eval_scenario(scenario, host() if host is not None else None)

    return test
