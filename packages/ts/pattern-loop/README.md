# @crewcompose/pattern-loop

The `loop@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Iterative Refinement**.

The body, a member or any nested pattern, runs again on its previous result until the result meets the bar (`until`), a guard on `on_iteration_end` escalates, or `max_iterations` is reached. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

```yaml
spec: crew/v1
pattern: loop@1
loop:
  max_iterations: 3
  until: { decision: pass }
  body:
    pattern: review@1
    review: { generator: writer, critic: editor }
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-loop` when a crew uses `loop@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-loop
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-loop/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/loop/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/loop/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
