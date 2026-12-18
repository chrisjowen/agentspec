# @crewcompose/pattern-hierarchy

The `hierarchy@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Hierarchical Task Decomposition**.

The root manager breaks the work down and delegates parts to its reports; a report that manages others delegates further, down to max_depth levels.

```yaml
spec: crew/v1
pattern: hierarchy@1
hierarchy:
  root: ceo
  managers:
    - { member: ceo, reports: [cto, cfo] }
    - { member: cto, reports: [dev] }
  max_depth: 2
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-hierarchy` when a crew uses `hierarchy@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-hierarchy
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-hierarchy/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/hierarchy/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/hierarchy/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
