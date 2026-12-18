# @crewcompose/pattern-human

The `human@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Human-in-the-Loop**.

The body prepares a result and the run pauses for approval, decided as a crew/v2 gate: approve continues (to `then`), fix sends the body back with instructions, deny stops. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

```yaml
spec: crew/v1
pattern: human@1
human:
  body: planner
  question: Run this migration plan?
  by: [handler:auto-approve-small, human]
  then: executor
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-human` when a crew uses `human@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-human
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-human/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/human/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/human/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
