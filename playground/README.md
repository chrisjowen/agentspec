# Crew Compose playground runner

The server behind the site's [playground](https://crewcompose.chrisjowen.net/playground/)
(`site/src/pages/playground.astro`). A visitor edits an `agent/v1` or `crew/v1` file set, picks a
harness and a model, and talks to it; this runner checks the files, runs them on the real
adapters and streams back every event the runtime evaluates.

```sh
wh-vault run --only OPENROUTER_API_KEY -- npx moon run playground:dev   # :8787, live runs
npx moon run playground:dev                                              # no key: checks only
npx moon run site:dev                                                    # the page; proxies /api/playground to :8787
```

## How a run goes

1. **Check.** The file set is written to a scratch directory and loaded with the reference
   validator (`loadAgent` or `loadCrew`), with the repository's `registry/` and the handler
   catalogue in `examples/handlers.yaml`. Diagnostics come back with their file and line.
2. **Sandbox.** MCP servers, remote agents and remote crew members are refused. Crew limits are
   lowered to at most 16 messages, 3 rounds and a 4-minute timeout.
3. **Bind.** Each agent (each crew member) gets a model: the visitor's pick, or the first
   `model.prefer` family the playground serves (see `src/models.ts`). Then `createAgent` or
   `createCrew` binds it to the chosen harness, so a harness's load-time refusals
   (`UnsupportedFeatureError`, `BindingError`) show up as they would for anyone.
4. **Run.** Each turn streams NDJSON: every agent/v1 and crew/v1 event through the adapter
   core's `observe` option, with each guard's verdict and each hook; each model call's tokens
   and cost; the guards' `ask`s, which wait up to two minutes for the visitor's answer; and the
   reply.

Function tools named `search_web` (or `web_search`) are a real web search: OpenRouter's web
plugin with the Exa engine, called through the metering proxy with the session's token, so it
uses the same key, shows in the trace with its cost and counts against the daily cap. It
returns up to five sources (title, URL, text) and runs at most 6 times a turn. It runs on the
server, so it works the same on all three harnesses. The support desk's `lookup_order` and
`refund_order` and the Kest crew's `shell` and `fetch_page` get canned results, and any other
tool a visitor invents gets a labelled mock; none of these touches the disk or the network.

## Catalogue metadata and starter prompts

`/check` and `POST /sessions` answer with the entry's `catalogue`: its `metadata` (agent/v1
§3.1, or a crew's) ready to show, with `title` (falling back to `name`), `tags`, `maturity`,
`owner`, `license`, `links`, `icon` and `starterPrompts`. Localised strings are in the request's
`locale` when the map has it, else in the metadata's `default_locale`. Without `metadata` it is
just the name. It is presentation only: nothing in it changes what runs.

- `icon` is `{ url }` for an `https://` icon, which the runner never fetches, or `{ file }` for a
  `file:` icon: its path in the file set the page sent, so the page shows its own copy. A
  `file:` icon must be an `.svg` in the file set (it is text; PNGs cannot be sent), and the
  validator refuses one that is not safe to render.
- A turn may be `{ "starter": "<id>" }` (or the starter's index) instead of `{ "text": … }`. It
  runs as an ordinary user turn with the starter's prompt, so `before_turn` and every other
  guard see it, and a crew's starter prompt is its run's input. Its `params` are the agent's
  params for the session, validated when the session starts, so they apply only on a session's
  first turn; a later starter with params is refused (409) rather than run without them.
- The playground otherwise has no params input: sessions start with each param's default.

## Kest

Files that use [Kest](../packages/py/crewcompose-kest) (a `kest` guard or hook, or an agent that
declares `kest@1`) run only where the runner has the sidecar: `KEST_SIDECAR` names the
`crewcompose-kest` command. Kest is licensed under PolyForm Shield 1.0.0 and is never a Crew Compose
dependency; the production image installs it as `crewcompose-kest`'s optional extra, in
`/opt/kest`, for the playground's Kest example. Elsewhere such files are refused with "Kest is
not installed on this playground runner".

A session that uses Kest gets a sidecar of its own on a loopback port, bound to the session's
files, with a minimal environment (`PATH`, `HOME`, two Python flags and the signing key): the
secret its `kest:` block names holds a key made for the session. Every kest policy must be a
`.rego` or `.cedar` file of the file set. The sidecar stops with the session, and at most
`MAX_KEST_SESSIONS` (4) run at once. Each entry the kest hook signs streams as a `kest` event
(operation, trust score, taints, chain tip), and the end of each turn streams each lineage it
wrote to as `kest-lineage`, with the result of verifying every Merkle link and signature.

```sh
uv sync --all-packages                    # the sidecar, with Kest, in .venv
KEST_SIDECAR=$PWD/.venv/bin/crewcompose-kest wh-vault run --only OPENROUTER_API_KEY -- npx moon run playground:dev
```

## The key and the money

`OPENROUTER_API_KEY` is read once at start-up and removed from the environment. Only the
metering proxy (`src/proxy.ts`, on a loopback port) holds it. Harnesses get the proxy's address
and a per-session token instead: Claude Code through `ANTHROPIC_BASE_URL`, Pi through its
OpenRouter model's base URL, Deep Agents through `ChatOpenAI`'s `baseURL`. The proxy:

- sends only the models in `src/models.ts`; a request for any other model goes to the
  session's own,
- caps each call's output at 8192 tokens,
- prices each call (OpenRouter's reported cost, which includes any web search, else the token
  counts) and adds it to the daily ledger, and
- refuses every call once the UTC day's spend reaches `DAILY_CAP_USD` (10 in production). The
  page then says the playground is paused until 00:00 UTC.

The ledger is written to `LEDGER_PATH` (a small volume in production), so a restart does not
reset the day.

## Sandboxed harnesses

Every tool call passes `src/sandbox.ts` before the agent's own guards. A session may call its
own tools and delegates, and only these harness built-ins:

| Harness | Built-ins allowed |
| --- | --- |
| Claude Agent SDK | `Skill` (and `Agent` for crew delegates). Claude Code runs with a clean environment, its home and working directory in the session's scratch directory. |
| Pi | `read`, of the session's skill files only, by absolute path. |
| Deep Agents | Its file tools, which work on in-memory state and the read-only `/skills/` mount, and `task` for delegates. |

The pod adds a read-only root filesystem, no service-account token, and an egress policy that
allows DNS and HTTPS to public addresses only.

## Limits

Requests are capped at 96 KB, except a turn, which may carry files; a file set at 16 files
(`.yaml`, `.yml`, `.md`, `.txt`, `.json`, `.rego`, `.cedar` and `.svg`), 24 KB each and 64 KB in
all; a message at 4,000 characters; a session at 30 turns. Sessions close after 15 idle minutes. At most
`MAX_ACTIVE_TURNS` turns run at once (2 in production) and `MAX_SESSIONS` sessions stay open.

## Media

A turn is `{ "text": "…", "parts": [ … ] }`, where `parts` are the visitor's files in the wire form
of agent/v1 §5.5: `{ "type": "file", "media_type": "image/png", "data": "<base64>", "name": "…" }`.
`src/media.ts` holds them to the upload limits before the agent runs: at most 4 files, 5 MB each and
12 MB in all (decimal megabytes, as `io.max_bytes` counts them). URL parts are refused, because the
playground never fetches media, and crews take text only. The text and the files go to
`session.turn` as parts, in order; a turn with no files sends the text alone, as before.

The agent's own `io.input` then applies: a part outside it is refused by the adapter core before the
harness sees the turn (`MediaError`), and streams as a reply with status `refused` and event `io`. A
reply with files carries them as `parts` in the same wire form, and the page shows images inline,
plays audio and video, and offers other files as downloads; a response with a part outside
`io.output` is withheld (status `withheld`, event `io`). Media tokens are part of the cost the proxy
reports for each model call, so they count against the session and the daily cap like any other.

## Deploying

The runner deploys with the site: `site/deploy/scripts/deploy.sh` (or the Deploy workflow on
every push to main) builds `deploy/Dockerfile` and applies `deploy/k8s/playground.yaml` in the
`crewcompose-site` namespace. The Secret it needs comes from the vault, once, and again after
rotating the key:

```sh
playground/deploy/scripts/secrets-from-vault.sh
```
