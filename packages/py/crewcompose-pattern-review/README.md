# crewcompose-pattern-review

The `review@1` interaction pattern for [`crew/v1`](../../../CREW_SPEC.md) crews, for the Python adapters. ADK calls this pattern **Generate and Review**.

A generator drafts an answer and a critic passes or fails it. Either may be a member or any nested pattern; the draft and the critique are kept as outputs. It composes: wherever it takes a member, it also takes any other pattern written in place (`{ pattern: committee@1, committee: {...} }`).

## Install

Installing the package adds the pattern: it registers its strategy under the `crewcompose.patterns` entry point group, and `create_crew` finds it there when a crew uses `review@1`. Without it, loading such a crew fails and names this package.

```sh
pip install crewcompose-pattern-review
```

Or register it yourself: `create_crew(path, adapter, patterns=standard_patterns().register(crewcompose_pattern_review.pattern))`.

The pattern's manifest is [`registry/pattern/crewcompose/review/1.0.0/pattern.yaml`](../../../registry/pattern/crewcompose/review/1.0.0/pattern.yaml).
