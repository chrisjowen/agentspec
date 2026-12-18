# crewcompose-pattern-hierarchy

The `hierarchy@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Hierarchical Task Decomposition**.

The root manager breaks the work down and delegates parts to its reports; a report that manages others delegates further, down to max_depth levels.

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `hierarchy@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-hierarchy
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_hierarchy.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/hierarchy/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/hierarchy/1.0.0/pattern.yaml).
