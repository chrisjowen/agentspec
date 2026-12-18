"""The agent as one session sees it: `{{params...}}` templates filled and `when:` applied (SPEC.md §5.2, §5.3)."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from crewcompose import (
    AGENT_TEMPLATE_ROOTS,
    HandlerCatalog,
    TemplateError,
    has_param_template,
    holds,
    render,
    render_text,
)
from crewcompose.handlers import handler_with_validator
from crewcompose.schemas import validate_issues
from crewcompose.template import holes, lookup, root_of, stringify

from .errors import ParamsError
from .types import HandlerEntry, McpServerSpec, ResolvedAgent


def agent_for_session(
    definition: ResolvedAgent, params: dict[str, Any], handlers: HandlerCatalog | None = None
) -> ResolvedAgent:
    """The agent as one session sees it.

    Every `{{params...}}` template in its prompt, tool descriptions, MCP headers and handler `with:`
    values is filled from the session's params, and every tool, sub-agent, MCP server, skill and
    optional guard whose `when:` does not hold is left out. It is worked out once, when the session is
    set up, so the harness and the model never see a filtered entry. `params` are already validated,
    with defaults applied. With a handler catalogue, a `with:` that a template filled is checked against
    its handler's schema. Raises ParamsError when a template cannot be filled.
    """
    scope = {"params": params}
    problems: list[str] = []

    def kept(item: Any) -> bool:
        return item.when is None or holds(item.when, scope)

    def text(value: str, where: str) -> str:
        try:
            return render_text(value, scope, AGENT_TEMPLATE_ROOTS)
        except TemplateError as error:
            problems.append(f"{where}: {error}")
            return value

    tools = [
        replace(tool, description=text(tool.description, f'tool "{tool.name}" description'))
        for tool in definition.tools
        if kept(tool)
    ]

    def server(spec: McpServerSpec) -> McpServerSpec:
        if spec.transport != "http":
            return spec
        headers: dict[str, str] = {}
        for key, value in spec.headers.items():
            where = f'mcp server "{spec.name}" header {key}'
            # A param value must not smuggle in a secret placeholder, which the session fills next.
            for expression in holes(value):
                if root_of(expression) == "params" and "${secret:" in stringify(
                    lookup(scope, expression.removesuffix("?"))
                ):
                    problems.append(
                        f"{where}: {{{{{expression}}}}} holds a ${{secret:...}} placeholder, which a param may not supply"
                    )
            headers[key] = text(value, where)
        return replace(spec, headers=headers)

    def entry(item: HandlerEntry, event: str, section: str) -> HandlerEntry:
        if not has_param_template(item.with_):
            return item
        where = f'{section}.{event} "{item.handler}" with'
        try:
            rendered = render(item.with_, scope, AGENT_TEMPLATE_ROOTS)
        except TemplateError as error:
            problems.append(f"{where}: {error}")
            return item
        info = handlers.get(item.handler) if handlers is not None else None
        validator = handler_with_validator(info) if info is not None else None
        if validator is not None:
            for issue in validate_issues(validator, rendered):
                problems.append(f'{where}{issue.pointer}: {issue.message} (schema from handler "{item.handler}")')
        return replace(item, with_=rendered)

    def section(by_event: dict[str, list[HandlerEntry]], kind: str) -> dict[str, list[HandlerEntry]]:
        # Only a guard marked optional can be removed by when:; the validator refuses any other.
        return {
            event: [entry(item, event, kind) for item in items if kind == "hooks" or not item.optional or kept(item)]
            for event, items in by_event.items()
        }

    session = replace(
        definition,
        prompt=text(definition.prompt, "prompt"),
        tools=tools,
        mcp=[server(spec) for spec in definition.mcp if kept(spec)],
        skills=[skill for skill in definition.skills if kept(skill)],
        hooks=section(definition.hooks, "hooks"),
        guards=section(definition.guards, "guards"),
    )
    if problems:
        raise ParamsError(problems)
    return session
