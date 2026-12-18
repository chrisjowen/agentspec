# crewcompose-pattern-committee

The `committee@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters.

Voters discuss a question in rounds, then vote; the chair can break ties.

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `committee@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-committee
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_committee.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/committee/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/committee/1.0.0/pattern.yaml).
