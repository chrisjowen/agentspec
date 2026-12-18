"""evals/v1: run the eval suites an agent or crew file names, on any harness (EVALS_SPEC.md).

Every tool is doubled unless a case opts in to the real one, guards and hooks run for real, each
expectation is checked against the attempt's result and transcript, and every attempt is reported
as an eval-report/v1 document. `eval_main` is `crewcompose eval`. The Python runtime runs agent/v1
and crew/v1 subjects; crew/v2 subjects are refused with an input error.
"""

from .cli import USAGE, eval_main, host_from
from .doubles import (
    Answer,
    DoubleFailure,
    HumanScript,
    MemberDoubleAdapter,
    answer,
    is_live,
    member_double_adapter,
    tool_double,
)
from .expect import DEFAULT_JUDGE_TIMEOUT_MS, ExpectContext, check, exceeded_limits
from .host import keyword_judge, reference_host, sample_handlers
from .record import Recorder
from .report import failures, junit_xml
from .run import harness_for, run_evals
from .run_agent import eval_definition, output_of, run_agent_attempt, tool_doubles
from .run_crew import eval_members, run_crew_attempt
from .suite import EvalInputError, EvalPlan, load_eval_plan, merge_fixtures
from .types import AttemptOutcome, Double, EvalCase, EvalHost, Expectation, Fixtures, HumanAnswer, zero_usage

__all__ = [
    "DEFAULT_JUDGE_TIMEOUT_MS",
    "USAGE",
    "Answer",
    "AttemptOutcome",
    "Double",
    "DoubleFailure",
    "EvalCase",
    "EvalHost",
    "EvalInputError",
    "EvalPlan",
    "ExpectContext",
    "Expectation",
    "Fixtures",
    "HumanAnswer",
    "HumanScript",
    "MemberDoubleAdapter",
    "Recorder",
    "answer",
    "check",
    "eval_definition",
    "eval_main",
    "eval_members",
    "exceeded_limits",
    "failures",
    "harness_for",
    "host_from",
    "is_live",
    "junit_xml",
    "keyword_judge",
    "load_eval_plan",
    "member_double_adapter",
    "merge_fixtures",
    "output_of",
    "reference_host",
    "run_agent_attempt",
    "run_crew_attempt",
    "run_evals",
    "sample_handlers",
    "tool_double",
    "tool_doubles",
    "zero_usage",
]
