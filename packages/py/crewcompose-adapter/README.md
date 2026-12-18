# crewcompose-adapter (Python)

The Python harness adapter core for `agent/v1`. It is the counterpart of the TypeScript
[`@crewcompose/adapter`](../../ts/adapter): the same steps, the same `HarnessAdapter`
strategy interface and the same conformance scenarios, written as async Python.

| Adapter | Package |
| --- | --- |
| LangChain Deep Agents | [`crewcompose-deepagents`](../crewcompose-deepagents) |
| Claude Agent SDK | [`crewcompose-claude-agent-sdk`](../crewcompose-claude-agent-sdk) |

```python
from crewcompose_adapter import GuardDecision, HandlerRegistry, create_agent
from crewcompose_deepagents import DeepAgentsAdapter

handlers = (
    HandlerRegistry()
    .hook("audit-log", lambda event, config: print(event.name, event.tool, event.verdict))
    .guard("ask-on", lambda event, config: GuardDecision("ask", "needs a human"))
)

agent = await create_agent(
    "agents/support/config.yaml",
    DeepAgentsAdapter(),
    handlers=handlers,
    tools={"lookup_order": lambda args, ctx: orders.get(args["order_id"])},
    approve=lambda request: ask_the_user(f"Allow {request.event.tool}?"),
)
session = await agent.start_session(params={"store": "Acme"})
result = await session.turn("Where is order A-1001?")
await session.close()
```

`create_agent` runs these steps before any session starts:

1. Load the agent file with the [`crewcompose`](../crewcompose) validator, then resolve
   every reference and hold it to the lock.
2. Bind a host implementation to every function tool, fill secrets, and require an
   applier for each extension block (or list the block in `ignore_extensions`).
3. Ask the adapter to `prepare`. It raises `UnsupportedFeatureError` listing every
   part the harness cannot carry, rather than dropping any of them, or `BindingError`
   when no preferred model can be served.

When a session starts, its params are validated (defaults applied), then
`agent_for_session` fills the agent's `{{params...}}` templates (prompt, tool descriptions,
MCP headers, handler `with:`) and drops the tools, sub-agents, MCP servers, skills and
optional guards whose `when:` does not hold. The harness only ever sees that view.

Sessions then run the agent/v1 events. The core runs the session, turn and response
events around the harness. Adapters report tool calls through `plan.gate` from the
harness's own interception point. Guards follow §7.4:

- They run in written order, and the first deny is final.
- `approve` is asked once when any guard says ask.
- A guard that fails denies, and so does `ask` when no approver is configured.

Tool implementations, guards, hooks and the approver may each be plain or async
functions.

`observe` sees every evaluated event as a `PolicyTrace` (each guard's verdict, the
decision, each hook run). `instrumentation` attaches telemetry and run tracking to every
agent, sub-agent, crew member and crew bound: by default [`crewcompose-otel`](../crewcompose-otel)
whenever an OTLP endpoint is configured and [`crewcompose-mlops`](../crewcompose-mlops) whenever a
file has an `mlops` block; `instrumentation=False` turns both off. A harness that knows the
model and tokens of a turn returns them as `HarnessTurn(text, usage=TokenUsage(...))`.

Memory, knowledge and sessions (SPEC.md §6.7–§6.9) run in the core, as in TypeScript:
register providers with `HandlerRegistry.memory(name, provider)` and
`.knowledge(name, provider)` (`InMemoryMemoryProvider`, `FileMemoryProvider` and
`InMemoryKnowledgeProvider` ship here), start sessions with an `identity`, and pass
`sessions=FileSessionStore(dir)` to keep them durably. `agent.resume_session(id)`
replays a stored session on any harness; `agent.memories(owner)` and
`agent.forget(owner)` inspect and delete what a user's memories hold.

## Media

An agent that declares `io` (agent/v1 §5.5) takes and gives more than text. A turn is
a string or a list of **message parts**, each a `TextPart` or a `FilePart` with a media
type, and an `ok` result has the whole response as `parts` beside the joined `text`:

```python
from crewcompose_adapter import FilePart, TextPart

result = await session.turn(
    [
        TextPart("Is this covered?"),
        FilePart("image/jpeg", data=photo_bytes, name="bumper.jpg"),
    ]
)
if result.status == "ok":
    for part in result.parts:
        if isinstance(part, FilePart) and part.media_type.startswith("audio/"):
            play(part.data)
```

- **Load time.** Each modality `io` declares needs the harness's `io.input.*` or
  `io.output.*` capability; the core checks this itself (a matrix with no row for a
  part counts as unsupported) and raises `UnsupportedFeatureError` rather than letting
  a harness drop media.
- **Each turn.** A part outside `io.input` (modality, `types`, `max_bytes`,
  `max_parts`) raises `MediaError` before any event runs. `before_turn` and
  `before_response` get `parts` (media type, size, name, URL: never bytes) and
  `match: { media }` narrows guards to them. A response with a part outside
  `io.output` comes back `withheld` with `event="io"`. An audio-only response has
  `text == ""`.
- **URL parts** are fetched by the host's `fetch_media(url, part)` option, after the
  `before_turn` guards have seen the URL. Without it a URL part raises `MediaError`.
- **Tools.** A tool implementation may return a list of parts. Each file part of a tool
  result is held to `io.input`, since the model reads it; a refused part fails the call
  and the model is told. Sub-agent tools return the sub-agent's parts, and remote
  agents return A2A file parts or HTTP `parts`. Arguments declared with
  `contentMediaType` and `contentEncoding: base64` show up as `parts` in
  `before_tool_call`.
- **File params** (`contentMediaType`) accept base64, a URL, or a `FilePart`, and are
  described, never inlined, to `render_prompt`, extension appliers and guards.

For adapter authors: a harness that declares an `io.input` flag implements
`send_parts(parts)` on its session (every file part arrives with its bytes) and may
return a `HarnessTurn(text, parts=[...])`. It runs tools with `await
tool.invoke_parts(args)` and reports the result with `gate.after(call, text,
is_error, parts)`; `tool.invoke(args)` still returns text, and raises `MediaError` if
the result carries files. `parts_from_json` and `parts_to_json` convert to and from the
JSON form (`data` as base64) used on the wire.

## Crews

`create_crew` loads a `crew/v1` file (its pattern from the registry, every local member's
agent file held to `crew.lock`), binds each local member to its harness and connects to
each remote member, then checks the capabilities the pattern needs. Nothing degrades
silently: a member that lacks one fails the load with `UnsupportedFeatureError`.

```python
from crewcompose import DirectoryRegistry
from crewcompose_adapter import create_crew

crew = await create_crew(
    "crew.yaml",
    DeepAgentsAdapter(),
    registry=DirectoryRegistry("registry", default_registry="crewcompose"),
    handlers=handlers,
)
result = await crew.run("Brief me on widgets.")
print(result.status, result.text, [f"{m.from_}->{m.to}" for m in result.transcript])
await crew.close()
```

Every message passes through the coordinator, which runs the crew's `before_message` and
`after_message` guards and hooks (`match: { from, to }`), records the transcript and
enforces `limits`. Patterns are strategies (`PatternStrategy`) in pattern packages of their
own: installing `crewcompose-pattern-<id>` registers it under the `crewcompose.patterns` entry
point group, and `create_crew` finds it there (`standard_patterns()`); a crew whose pattern is
not installed fails to load and names the package. The standard ones are `orchestrator@1`,
`committee@1`, `parallel@1`, `hierarchy@1`, `review@1`, `loop@1` and `human@1`; a composite
pattern runs a member or a nested pattern with `CrewContext.run_unit`, and `human@1` asks the
`human` channel passed to `create_crew`. Register others in a `PatternRegistry`. Remote members and `remote:` agent tools are
reached by `connect_remote` over A2A (JSON-RPC, SSE streaming), MCP (Streamable HTTP) or
plain HTTP; pass `RemoteOptions` to supply the HTTP or MCP client.

An adapter declares its crew capabilities as `crew` and can return a `HarnessTurn` with
`cost_usd` from `send` to support `limits.budget_usd`.

## Evals and catalogue metadata

`crewcompose_adapter.evals` runs the eval suites an agent or crew/v1 file names in `evals`
([`EVALS_SPEC.md`](../../../EVALS_SPEC.md)); `crewcompose-py eval` is its command line, with the
options, report and exit codes of the TypeScript `crewcompose eval`. Every tool, MCP tool and crew
member is answered by its double unless a case opts in with `live: true`; guards run for real
with the host's handlers, and judges are handlers of kind `judge`
(`HandlerRegistry().judge(name, fn)`). crew/v2 cases run on the TypeScript runner only, like the
rest of crew/v2. Runtimes never read `evals`: `load_agent` and `load_crew` leave the suites
unread.

`ResolvedAgent.metadata` carries the agent's catalogue metadata (`SPEC.md` §3.1), which nothing
in the runtime reads for behaviour; `agent_card(agent, url=...)` maps it onto an A2A agent card.

## Conformance

`crewcompose_adapter.conformance` runs the shared scenarios in
[`conformance/scenarios`](../../../conformance/scenarios) and
[`conformance/crews`](../../../conformance/crews) under pytest:

```python
from crewcompose_adapter.conformance import conformance_test, crew_conformance_test

test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
test_crew_conformance = crew_conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
```

Scenarios with remote agents start the fake A2A/HTTP agent in
[`conformance/fixtures/a2a-server.mjs`](../../../conformance/fixtures/a2a-server.mjs), so
they need `node` on the `PATH`.

`ScriptedModel` is the fake model backend. `live_smoke(adapter)` runs one tool call
through a real model for the optional live tests.
