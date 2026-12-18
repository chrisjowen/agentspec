"""One running agent session and what each turn returns (agent/v1 §7, §5.4)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

from .adapter import UNSET, HarnessSession, TokenUsage
from .errors import SessionDeniedError
from .output import Answer, SessionOutput, answer, harness_turn, produce
from .policy import Decision, Policy
from .ui import UiEvent


@dataclass(frozen=True, slots=True)
class TurnResult:
    #: `ok`; `denied` when a before_turn guard denied the input; `withheld` when a before_response guard withheld
    #: the response; `invalid` (event `output`, code `output-invalid`) when the answer did not match the declared
    #: output after every retry, so nothing of it is delivered.
    status: Literal["ok", "denied", "withheld", "invalid"]
    text: str | None = None
    event: str | None = None
    reason: str | None = None
    #: True once an after_turn guard has denied: no further turns run.
    ended: bool = False
    #: What the turn cost, when the harness reports it (`ok` and `invalid` turns).
    cost_usd: float | None = None
    #: The model and tokens the turn used, when the harness reports them (`ok` turns only).
    usage: TokenUsage | None = None
    #: The answer's validated value, for an agent that declares an `output` (§5.4): typed JSON, or a ui@1 component tree.
    #: `UNSET` (the default) when the turn has no output at all; `None` is a legitimate JSON `null`.
    output: Any = UNSET
    #: For kind ui: the tree as the `ui` stream event, next to its text fallback.
    ui: UiEvent | None = None
    #: For kind ui: why an `after_ui` guard withheld the tree; `text` carries the fallback instead.
    ui_withheld: str | None = None
    #: `output-invalid` for an `invalid` turn.
    code: str | None = None
    #: For an `invalid` turn: why the last answer did not match the declared output.
    errors: list[str] | None = None


class AgentSession:
    """One session: turns pass through before_turn, the harness, before_response and after_turn."""

    def __init__(self, session_id: str, policy: Policy, harness: HarnessSession, output: SessionOutput | None = None) -> None:
        self.id = session_id
        self.policy = policy
        self._harness = harness
        self._output = output
        self._ended = False
        self._closed = False
        self._answers = 0

    @property
    def ended(self) -> bool:
        """True once an after_turn guard has denied: no further turns run."""
        return self._ended

    async def turn(self, text: str) -> TurnResult:
        if self._ended or self._closed:
            raise SessionDeniedError("after_turn", "the session has ended")
        before = await self.policy.evaluate("before_turn", {"input": text})
        if before.verdict == "deny":
            return TurnResult("denied", event="before_turn", reason=before.reason or "denied")
        turn = harness_turn(await self._harness.send(text))
        shaped, cost, usage = Answer(turn.text), turn.cost_usd, turn.usage
        if self._output is not None:
            produced = await produce(self._output, self._harness, turn)
            cost = produced.cost_usd
            if produced.errors:
                retries = self._output.spec.retries
                reason = f"the answer did not match the declared output after {retries + 1} attempt{'s' if retries else ''}: {'; '.join(produced.errors)}"
                return TurnResult(
                    "invalid",
                    event="output",
                    reason=reason,
                    ended=self._ended,
                    cost_usd=cost,
                    usage=usage,
                    code="output-invalid",
                    errors=produced.errors,
                )
            self._answers += 1
            shaped = await answer(self._output.spec, produced, self.policy, text, f"{self.id}:ui:{self._answers}")
        response = shaped.text
        extra: dict[str, Any] = {}
        if shaped.output is not UNSET:
            extra["output"] = shaped.output
        if shaped.ui is not None:
            extra["ui"] = shaped.ui
        spent: dict[str, Any] = {}
        if cost is not None:
            spent["cost_usd"] = cost
        if usage is not None:
            spent["usage"] = usage
        decision = await self.policy.evaluate("before_response", {"input": text, "response": response, **extra})
        after = await self.policy.evaluate(
            "after_turn", {"input": text, "response": response if decision.verdict == "allow" else None, **spent}
        )
        if after.verdict == "deny":
            self._ended = True
        if decision.verdict == "deny":
            return TurnResult("withheld", event="before_response", reason=decision.reason or "withheld", ended=self._ended)
        return TurnResult(
            "ok",
            text=response,
            ended=self._ended,
            cost_usd=cost,
            usage=usage,
            output=shaped.output,
            ui=shaped.ui,
            ui_withheld=shaped.ui_withheld,
        )

    async def dispatch(
        self,
        event: str,
        data: dict[str, Any] | None = None,
        *,
        tool: str | None = None,
        mcp: str | None = None,
        skill: str | None = None,
    ) -> Decision:
        """Fire an extension-defined event. Returns the guards' decision."""
        return await self.policy.evaluate(event, data or {}, tool=tool, mcp=mcp, skill=skill)

    async def close(self) -> None:
        """Close the harness session and run `on_session_end`."""
        if self._closed:
            return
        self._closed = True
        await self._harness.close()
        await self.policy.evaluate("on_session_end", {"reason": "denied" if self._ended else "closed"})
