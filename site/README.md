# agentspec site

The docs and marketing site, built with [Astro Starlight](https://starlight.astro.build).

```sh
npx moon run site:dev        # http://127.0.0.1:4321 with live reload
npx moon run site:preview    # build, then serve dist/ (search only works here)
npx moon run site:check      # typecheck scripts, build, validate every YAML example
```

## Pages that come from the repository

`moon run site:sync` (a dependency of `dev` and `build`) runs [`scripts/sync.ts`](scripts/sync.ts), which writes these gitignored files:

| Output | Source |
| --- | --- |
| `src/content/docs/reference/fields.md` | `schema/*.schema.json` |
| `src/content/docs/reference/specification.md` | `SPEC.md` |
| `src/generated/data.json` | The capability matrices in each adapter README, and tables in `SPEC.md` (events, diagnostic codes, reference kinds, versions, model, match, MCP forms, top-level keys) |

Edit the source, not the output. The sync fails if an adapter README loses its `<!-- capabilities:start -->` block, if adapters disagree on the parts they list, or if SPEC.md's event table and the schema's events differ. The examples page includes `examples/*` directly.

## Checked examples

`moon run site:check-examples` runs every ```` ```yaml ```` block in `src/content/docs`, and every file in `src/examples`, through the reference validator, with `registry/` as the registry (default `agentspec`) and `examples/handlers.yaml` as the handler catalogue. Fragments made only of core keys are checked inside a minimal agent. Code-fence meta controls a block:

| Meta | Effect |
| --- | --- |
| `expect=<code>[,<code>]` | The block must fail with exactly these diagnostic codes. |
| `base=<repo-relative dir>` | Where `file:` references resolve from, for example `base=examples/reviewer`. |
| `check=skip` | Not checked. Say why next to the block. |

## Hosting

Live at <https://agentspec.chrisjowen.net>: an nginx pod in the `agentspec-site` namespace on the Hostinger k3s node, behind Traefik with a Let's Encrypt certificate. The image holds only `dist/` and [`deploy/nginx.conf`](deploy/nginx.conf).

```sh
site/deploy/scripts/deploy.sh   # build, import the image over SSH, apply deploy/k8s/site.yaml
site/deploy/scripts/dns.sh      # once: the Route 53 A record for agentspec.chrisjowen.net
```
