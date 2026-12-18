# @crewcompose/pattern-committee

The `committee@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews.

Voters discuss a question in rounds, then vote; the chair can break ties.

```yaml
spec: crew/v1
pattern: committee@1
committee:
  rounds: 2
  visibility: blind-until-reveal
  vote: { method: majority, options: [approve, reject] }
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-committee` when a crew uses `committee@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-committee
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-committee/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/committee/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/committee/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
