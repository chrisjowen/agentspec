# crewcompose-kest

Optional [Kest](https://github.com/eterna2/kest) integration for crewcompose: a `kest` guard that checks events against Rego or Cedar policies with Kest's engines, a `kest` hook that signs each event into a Kest lineage (an Ed25519-signed Merkle DAG passport), the settings block of the `kest@1` extension, and a local HTTP sidecar that serves the same handlers to the TypeScript adapters ([`@crewcompose/kest`](../../ts/kest)).

## Kest is installed separately

Kest is licensed under the [PolyForm Shield License 1.0.0](https://polyformproject.org/licenses/shield/1.0.0/), which is not an open source licence. Crew Compose does not bundle it and nothing in Crew Compose depends on it: this package imports it only when a `Kest` is created. Check its terms suit you, then install it yourself:

```sh
pip install "crewcompose-kest[kest]"    # adds kest[rego,cedar]
# or: pip install crewcompose-kest "kest[rego,cedar]"
```

Without Kest, `Kest(...)` raises `KestNotInstalledError`, which says how to install it; without the engine a policy needs (`regopy` for Rego, `cedarpy` for Cedar) the guard fails with the extra to install. A guard that fails denies.

## Use

```python
from crewcompose_adapter import HandlerRegistry, create_crew
from crewcompose_kest import Kest, kest_applier, load_settings, register_kest

kest = Kest(load_settings("examples/kest-crew/agents/lead.yaml")).bind("examples/kest-crew/crew.yaml")
handlers = register_kest(HandlerRegistry(), kest)
crew = await create_crew("examples/kest-crew/crew.yaml", adapter, handlers=handlers, extensions={"kest": kest_applier})
```

- `Kest(settings, root=".", secrets=os.environ.get, identity=None)`: one per host. `settings` is the `kest:` block (`KestSettings.from_block`, `settings_from_agent(resolved_agent)` or `load_settings(path)`); `secrets` fills `signing_key`; `identity` overrides the block with any Kest `IdentityProvider` (SPIRE, AWS, OIDC).
- `kest.bind(path)`: resolve the kest policies an agent or crew file names (and the agent files it references) against the file that names them, and load them now. Other policy references resolve against `root`.
- `register_kest(registry, kest)`: the `kest` guard and hook. Agents that declare `kest@1` need the `kest_applier` extension applier (it changes nothing in the prompt).
- `kest.check(event, config)`, `kest.record(event, config)`, `kest.decide(request)`: the guard, the hook and the crew/v2 gate decider, on a `KestEvent`.
- `kest.lineage(key)`, `kest.verify(key, trusted=None)`, `kest.state(key)`: a lineage's entries, its verification (every Merkle link and every signature, else `LineageError`) and its trust score and taints. A crew run's lineage is keyed by its run id; a crew/v2 workflow instance's by `<workflow>/<key>`.
- `kest.baggage(key)`, `kest.baggage_header(key)`, `kest.adopt(key, baggage)`: carry a lineage to another host as OpenTelemetry baggage and continue it there.

The `with:` of a kest entry:

| Key | For | Meaning |
| --- | --- | --- |
| `policy` | guards, gates | The Rego or Cedar policy, as a `file:` reference. |
| `engine` | guards, gates | `rego` or `cedar`; defaults to the file's extension. |
| `on_deny` | guards | `deny` (default) or `ask`. |
| `on_allow` | gates | `ask` (default: the next decider decides) or `approve`. |
| `classification` | hooks | The entry's Kest classification: `system` (default), `data`, `critic`, `snapshot`, `sanitizer`. |
| `add_taints`, `remove_taints`, `origin` | hooks | Taints and a Kest origin for this entry, on top of the block's taint rules. |

## The sidecar

```sh
KEST_SIGNING_KEY=... crewcompose-kest serve --settings examples/kest-crew/agents/lead.yaml \
  --bind examples/kest-crew/crew.yaml [--port 8787] [--root .] [--host 127.0.0.1]
```

JSON over HTTP: `POST /v1/guard {event, config}`, `POST /v1/hook {event, config}`, `POST /v1/gate {request, config}`, `GET /v1/lineage/<key>` (and `/verify`, `/baggage`, `POST /adopt`), `GET /v1/public-key`, `GET /healthz`. Events are the TypeScript adapter's `PolicyEvent`s as they are. It listens on 127.0.0.1 by default: anything that can reach it can sign entries as the workload.

See [the docs page](https://crewcompose.chrisjowen.net/integrations/kest/) for what a policy sees and how the example crew behaves.
