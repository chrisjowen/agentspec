# The playground runner: playground/ and the adapters and pattern packages it runs, from source (node strips the
# types), with production dependencies only. Built with the repository root as the context;
# Dockerfile.dockerignore next to this file lets only those sources in.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/ts/crewcompose/package.json packages/ts/crewcompose/
COPY packages/ts/adapter/package.json packages/ts/adapter/
COPY packages/ts/adapter-claude-agent-sdk/package.json packages/ts/adapter-claude-agent-sdk/
COPY packages/ts/adapter-deepagents/package.json packages/ts/adapter-deepagents/
COPY packages/ts/adapter-pi/package.json packages/ts/adapter-pi/
COPY packages/ts/kest/package.json packages/ts/kest/
COPY packages/ts/pattern-orchestrator/package.json packages/ts/pattern-orchestrator/
COPY packages/ts/pattern-committee/package.json packages/ts/pattern-committee/
COPY packages/ts/pattern-parallel/package.json packages/ts/pattern-parallel/
COPY packages/ts/pattern-hierarchy/package.json packages/ts/pattern-hierarchy/
COPY packages/ts/pattern-review/package.json packages/ts/pattern-review/
COPY packages/ts/pattern-loop/package.json packages/ts/pattern-loop/
COPY packages/ts/pattern-human/package.json packages/ts/pattern-human/
COPY playground/package.json playground/
# Only the runner's workspace and the workspaces it depends on; no install scripts run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace=@crewcompose/playground

# Kest, for the playground's Kest example only. Kest is licensed under PolyForm Shield 1.0.0 and is
# never an crewcompose dependency: this image installs it as crewcompose-kest's optional extra, with the
# crewcompose-kest sidecar, into /opt/kest on a Python of its own (uv-managed, in /opt/python).
FROM node:24-bookworm-slim AS kest
COPY --from=ghcr.io/astral-sh/uv:0.9.9 /uv /usr/local/bin/uv
ENV UV_PYTHON_INSTALL_DIR=/opt/python \
    UV_PYTHON_PREFERENCE=only-managed \
    UV_PROJECT_ENVIRONMENT=/opt/kest \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy
WORKDIR /src
COPY pyproject.toml uv.lock ./
COPY packages/py packages/py
# Kest's Rego engine (regopy) needs libatomic, which the slim image leaves out.
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
RUN uv sync --frozen --no-dev --no-editable --package crewcompose-kest --extra kest --python 3.12 \
 && /opt/kest/bin/python -c 'import crewcompose_kest, kest, regopy, cedarpy'

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    CREWCOMPOSE_ROOT=/app \
    PORT=8787 \
    HOME=/tmp \
    PLAYGROUND_WORK_DIR=/tmp/playground \
    LEDGER_PATH=/data/spend.json \
    KEST_SIDECAR=/opt/kest/bin/crewcompose-kest
WORKDIR /app
COPY --from=deps /app /app
COPY --from=kest /opt/python /opt/python
COPY --from=kest /opt/kest /opt/kest
COPY packages/ts/crewcompose/src packages/ts/crewcompose/src
COPY packages/ts/crewcompose/schema packages/ts/crewcompose/schema
COPY packages/ts/adapter/src packages/ts/adapter/src
COPY packages/ts/adapter-claude-agent-sdk/src packages/ts/adapter-claude-agent-sdk/src
COPY packages/ts/adapter-deepagents/src packages/ts/adapter-deepagents/src
COPY packages/ts/adapter-pi/src packages/ts/adapter-pi/src
COPY packages/ts/kest/src packages/ts/kest/src
COPY packages/ts/pattern-orchestrator/src packages/ts/pattern-orchestrator/src
COPY packages/ts/pattern-committee/src packages/ts/pattern-committee/src
COPY packages/ts/pattern-parallel/src packages/ts/pattern-parallel/src
COPY packages/ts/pattern-hierarchy/src packages/ts/pattern-hierarchy/src
COPY packages/ts/pattern-review/src packages/ts/pattern-review/src
COPY packages/ts/pattern-loop/src packages/ts/pattern-loop/src
COPY packages/ts/pattern-human/src packages/ts/pattern-human/src
COPY playground/src playground/src
COPY registry registry
COPY examples/handlers.yaml examples/handlers.yaml
USER node
EXPOSE 8787
CMD ["node", "--conditions=crewcompose-source", "playground/src/main.ts"]
