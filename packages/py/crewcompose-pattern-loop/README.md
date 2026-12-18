# crewcompose-pattern-loop

The `loop@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Iterative Refinement**.

The body, a member or any nested pattern, runs again on its previous result until the result meets the bar (`until`), a guard on `on_iteration_end` escalates, or `max_iterations` is reached. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `loop@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-loop
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_loop.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/loop/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/loop/1.0.0/pattern.yaml).
