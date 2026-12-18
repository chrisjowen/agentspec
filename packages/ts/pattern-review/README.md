# @crewcompose/pattern-review

The `review@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Generate and Review**.

A generator drafts an answer and a critic passes or fails it. Either may be a member or any nested pattern; the draft and the critique are kept as outputs. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

```yaml
spec: crew/v1
pattern: review@1
review:
  generator: writer
  critic: editor
  criteria: Under twenty words.
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-review` when a crew uses `review@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-review
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-review/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/review/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/review/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
