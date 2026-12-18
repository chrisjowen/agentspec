# crewcompose-pattern-parallel

The `parallel@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Parallel Fan-Out and Gather**.

Every branch, a member or any nested pattern, works on the input at the same time; each result is kept under the branch's own key, then a member or a reducer gathers them. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `parallel@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-parallel
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_parallel.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/parallel/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/parallel/1.0.0/pattern.yaml).
