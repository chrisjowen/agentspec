# crewcompose (Python)

The Python port of the agent/v1 reference validator and lock-file resolver in
[`packages/ts/crewcompose`](../../ts/crewcompose). It implements every check in
[SPEC.md](../../../SPEC.md) §12.1 with the same diagnostic codes, JSON Pointers and
messages, and writes byte-identical lock files.

```python
from crewcompose import DirectoryRegistry, validate_file

registry = DirectoryRegistry("registry", default_registry="crewcompose")
result = validate_file("examples/persona/config.yaml", registry=registry)
if not result.valid:
    for d in result.diagnostics:
        print(d.code, d.pointer, d.message)
```

The CLI mirrors the TypeScript one (same flags, output and exit codes):

```sh
uv run crewcompose-py validate examples/*/config.yaml --registry registry --default-registry crewcompose --handlers examples/handlers.yaml
uv run crewcompose-py lock examples/reviewer/config.yaml --registry registry --check
```

The JSON Schemas in `src/crewcompose/schema/` are copies of the repository's `schema/`
directory; a test fails if they drift.

Known differences from the TypeScript validator, all edge cases: only the first YAML
syntax error is reported (duplicate keys are all reported), explicit YAML 1.1 tags such
as `!!timestamp` load as strings, schema patterns that use JavaScript-only regex
features (such as `\p{L}`) fail to compile, and integers above 2^53 become floats.
