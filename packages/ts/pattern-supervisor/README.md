# @crewcompose/pattern-supervisor

The `supervisor@1` crew pattern for [`crew/v2`](../../../WORKFLOW_SPEC.md) crews: an always-on supervisor. Each time a trigger without `start:` wakes the crew, it runs the intake step, reads the work items from its value, and starts the dispatch workflow for every item whose key has no instance yet, up to `limits.max_in_flight`.

```yaml
spec: crew/v2
pattern: supervisor@1
supervisor:
  intake: { do: command:backlog, items: tasks }
  dispatch: { start: workflow:ship, key: "{{item.id}}" }
```

## Install

Installing the package adds the pattern: `createWorkflowCrew` imports `@crewcompose/pattern-supervisor` (its `workflowPattern` export) when a crew uses `supervisor@1`, and fails with the package name when it is not installed. A host can also pass it in `patterns: { 'supervisor@1': supervisor }`.

```sh
npm install @crewcompose/pattern-supervisor
```

The manifest is [`registry/pattern/crewcompose/supervisor/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/supervisor/1.0.0/pattern.yaml).
