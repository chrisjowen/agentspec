# crewcompose-pattern-orchestrator

The `orchestrator@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Coordinator/Dispatcher**.

One member, the lead, plans the work and delegates tasks to the other members, one delegate tool each (or native sub-agents where the harness has them).

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `orchestrator@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-orchestrator
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_orchestrator.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/orchestrator/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/orchestrator/1.0.0/pattern.yaml).
