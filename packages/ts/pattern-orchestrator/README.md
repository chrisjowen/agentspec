# @crewcompose/pattern-orchestrator

The `orchestrator@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Coordinator/Dispatcher**.

One member, the lead, plans the work and delegates tasks to the other members, one delegate tool each (or native sub-agents where the harness has them).

```yaml
spec: crew/v1
pattern: orchestrator@1
orchestrator:
  lead: lead
  delegates: [researcher, writer]
  mode: auto
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-orchestrator` when a crew uses `orchestrator@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-orchestrator
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-orchestrator/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/orchestrator/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/orchestrator/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
