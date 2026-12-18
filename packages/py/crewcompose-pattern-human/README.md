# crewcompose-pattern-human

The `human@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Human-in-the-Loop**.

The body prepares a result and the run pauses for approval, decided as a crew/v2 gate: approve continues (to `then`), fix sends the body back with instructions, deny stops. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `human@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-human
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_human.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/human/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/human/1.0.0/pattern.yaml).
