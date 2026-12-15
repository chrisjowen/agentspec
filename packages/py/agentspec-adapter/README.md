# agentspec-adapter (Python)

The Python harness adapter core for `agent/v1`. It is the counterpart of the TypeScript
[`@agentspec/adapter`](../../ts/adapter): the same steps, the same `HarnessAdapter`
strategy interface and the same conformance scenarios, written as async Python.

| Adapter | Package |
| --- | --- |
| LangChain Deep Agents | [`agentspec-deepagents`](../agentspec-deepagents) |
| Claude Agent SDK | [`agentspec-claude-agent-sdk`](../agentspec-claude-agent-sdk) |

```python
from agentspec_adapter import GuardDecision, HandlerRegistry, create_agent
from agentspec_deepagents import DeepAgentsAdapter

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

1. Load the agent file with the [`agentspec`](../agentspec) validator, then resolve
   every reference and hold it to the lock.
2. Bind a host implementation to every function tool, fill secrets, and require an
   applier for each extension block (or list the block in `ignore_extensions`).
3. Ask the adapter to `prepare`. It raises `UnsupportedFeatureError` listing every
   part the harness cannot carry, rather than dropping any of them, or `BindingError`
   when no preferred model can be served.

Sessions then run the agent/v1 events. The core runs the session, turn and response
events around the harness. Adapters report tool calls through `plan.gate` from the
harness's own interception point. Guards follow §7.4:

- They run in written order, and the first deny is final.
- `approve` is asked once when any guard says ask.
- A guard that fails denies, and so does `ask` when no approver is configured.

Tool implementations, guards, hooks and the approver may each be plain or async
functions.

## Conformance

`agentspec_adapter.conformance` runs the shared scenarios in
[`conformance/scenarios`](../../../conformance/scenarios) under pytest:

```python
from agentspec_adapter.conformance import conformance_test

test_conformance = conformance_test(lambda script: MyAdapter(model=FakeModel(script)))
```

`ScriptedModel` is the fake model backend. `live_smoke(adapter)` runs one tool call
through a real model for the optional live tests.
