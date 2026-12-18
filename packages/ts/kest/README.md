# @crewcompose/kest

Optional [Kest](https://github.com/eterna2/kest) integration for the TypeScript adapters: the `kest` guard, hook and crew/v2 gate decider, with the same names and behaviour as the Python ones, served by the `crewcompose-kest` sidecar ([`packages/py/crewcompose-kest`](../../py/crewcompose-kest)). Kest is a Python library, so the TypeScript side never loads it: it posts each event to the sidecar, which runs Kest's Rego and Cedar engines and keeps the signed lineages.

Kest is licensed under the [PolyForm Shield License 1.0.0](https://polyformproject.org/licenses/shield/1.0.0/) and is not bundled: install it with the sidecar yourself (`pip install "crewcompose-kest[kest]"`) once you have checked its terms suit you.

```sh
KEST_SIGNING_KEY=... crewcompose-kest serve --settings examples/kest-crew/agents/lead.yaml --bind examples/kest-crew/crew.yaml
```

```ts
import { HandlerRegistry, createCrew } from '@crewcompose/adapter';
import { kestApplier, registerKest } from '@crewcompose/kest';

const handlers = new HandlerRegistry();
const kest = registerKest(handlers, { url: 'http://127.0.0.1:8787' });
const crew = await createCrew('examples/kest-crew/crew.yaml', { adapter, handlers, extensions: { kest: kestApplier }, registry });
```

- `registerKest(registry, options | client)` registers `kest` as a guard, a hook and a gate decider, and returns the `KestClient`. Its catalogue entry carries `KEST_WITH_SCHEMA`, the same `with:` schema as [`examples/handlers.yaml`](../../../examples/handlers.yaml).
- A guard whose call fails (the sidecar is not running, a policy does not load) throws a `KestSidecarError`, and the adapter denies: checks fail closed. The message says how to start the sidecar.
- `KestClient` also reads lineages: `lineage(key)`, `verify(key)`, `baggage(key)` (OpenTelemetry baggage and a W3C `baggage` header for a request to a remote agent; the adapters do not add it for you yet), `adopt(key, baggage)`, `publicKey()` and `health()`.
- `kestApplier` is the extension applier for agents that declare `kest@1` (it adds nothing to the prompt).

The tests start the real sidecar from the uv workspace (`uv sync --all-packages`), and skip those cases when `uv` is not installed. See [the docs page](https://crewcompose.chrisjowen.net/integrations/kest/).
