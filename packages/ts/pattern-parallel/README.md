# @crewcompose/pattern-parallel

The `parallel@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews. ADK calls this pattern **Parallel Fan-Out and Gather**.

Every branch, a member or any nested pattern, works on the input at the same time; each result is kept under the branch's own key, then a member or a reducer gathers them. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

```yaml
spec: crew/v1
pattern: parallel@1
parallel:
  branches:
    - { key: security, run: sec, task: Check it for security problems. }
    - { key: usability, run: ux }
  gather: { member: synth }      # or { reducer: concat | json }
```

## Install

Installing the package adds the pattern: `createCrew` imports `@crewcompose/pattern-parallel` when a crew uses `parallel@1`, and fails with the package name when it is not installed.

```sh
npm install @crewcompose/pattern-parallel
```

Where importing by name is not possible (a bundle), register it once instead:

```ts
import '@crewcompose/pattern-parallel/register';
// or: createCrew(path, { adapter, patterns: standardPatterns().register(pattern) })
```

The pattern's manifest (the schema of its block) is [`registry/pattern/crewcompose/parallel/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/parallel/1.0.0/pattern.yaml). Its conformance scenarios are in [`conformance/crews`](../../../conformance/crews).
