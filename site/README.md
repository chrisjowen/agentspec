# Crew Compose site

The docs and marketing site, built with [Astro Starlight](https://starlight.astro.build).

```sh
npx moon run site:dev        # http://127.0.0.1:4321 with live reload
npx moon run site:preview    # build, then serve dist/ (search only works here)
npx moon run site:check      # typecheck scripts, test, build, validate every YAML example
```

## Pages that come from the repository

`moon run site:sync` (a dependency of `dev` and `build`) runs [`scripts/sync.ts`](scripts/sync.ts), which writes these gitignored files:

| Output | Source |
| --- | --- |
| `src/content/docs/reference/fields.md` | `schema/*.schema.json` |
| `src/content/docs/reference/specification.md` | `SPEC.md` |
| `src/content/docs/reference/crew-specification.md` | `CREW_SPEC.md` |
| `src/content/docs/reference/workflow-specification.md` | `WORKFLOW_SPEC.md` |
| `src/content/docs/reference/evals-specification.md` | `EVALS_SPEC.md` |
| `src/generated/data.json` | The capability matrices in each adapter README, tables in `SPEC.md` (events, diagnostic codes, reference kinds, versions, model, match, MCP forms, top-level keys, catalogue metadata), `CREW_SPEC.md` and `EVALS_SPEC.md` (fixtures, expectations, result objects) |

Edit the source, not the output. The sync fails if an adapter README loses its `<!-- capabilities:start -->` block, if adapters disagree on the parts they list, or if SPEC.md's event table and the schema's events differ. The examples page includes `examples/*` directly.

## Checked examples

`moon run site:check-examples` runs every ```` ```yaml ```` block in `src/content/docs`, and every file in `src/examples`, through the reference validator, with `registry/` as the registry (default `crewcompose`) and `examples/handlers.yaml` as the handler catalogue. Fragments made only of core keys are checked inside a minimal agent, and `spec: evals/v1` suites are checked on their own, without a subject. Code-fence meta controls a block:

| Meta | Effect |
| --- | --- |
| `expect=<code>[,<code>]` | The block must fail with exactly these diagnostic codes. |
| `base=<repo-relative dir>` | Where `file:` references resolve from, for example `base=examples/reviewer`. |
| `check=skip` | Not checked. Say why next to the block. |

## Hosting

Live at <https://crewcompose.chrisjowen.net>, in the `crewcompose-site` namespace on the Hostinger k3s node, behind Traefik with a Let's Encrypt certificate: an nginx pod serving `dist/` (the image holds only `dist/` and [`deploy/nginx.conf`](deploy/nginx.conf)), and the playground runner ([`playground/`](../playground)), which the ingress sends `/api/playground` to. The pre-rename host, agentspec.chrisjowen.net, is a permanent redirect to the same path here.

The Deploy workflow (`.github/workflows/deploy.yml`) deploys both on every push to main while the repository variable `DEPLOY_ENABLED` is `true`. It and a laptop run the same script:

```sh
site/deploy/scripts/deploy.sh [all|site|playground]   # build, import the images over SSH, apply the manifests
site/deploy/scripts/dns.sh                             # once: the Route 53 A records for both hosts
```

The script reaches the node only through its deploy gate, [`deploy/node/crewcompose-deploy`](deploy/node/crewcompose-deploy) (`/usr/local/bin/crewcompose-deploy` on the node), which imports an image and applies a manifest in this namespace, nothing else. The workflow's key, `NODE_SSH_KEY` in the `production` environment, is pinned to the gate in root's `authorized_keys`; its public half is [`deploy/node/deploy-key.pub`](deploy/node/deploy-key.pub), and the repository variable `DEPLOY_HOST_KNOWN_HOSTS` pins the node's host key. After changing the gate or the key, from a machine with root SSH to the node:

```sh
site/deploy/scripts/install-deploy-gate.sh
```
