# The playground runner: playground/ and the adapters it runs, from source (node strips the
# types), with production dependencies only. Built with the repository root as the context;
# Dockerfile.dockerignore next to this file lets only those sources in.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/ts/agentspec/package.json packages/ts/agentspec/
COPY packages/ts/adapter/package.json packages/ts/adapter/
COPY packages/ts/adapter-claude-agent-sdk/package.json packages/ts/adapter-claude-agent-sdk/
COPY packages/ts/adapter-deepagents/package.json packages/ts/adapter-deepagents/
COPY packages/ts/adapter-pi/package.json packages/ts/adapter-pi/
COPY packages/ts/kest/package.json packages/ts/kest/
COPY playground/package.json playground/
# Only the runner's workspace and the workspaces it depends on; no install scripts run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace=@agentspec/playground

# Kest, for the playground's Kest example only. Kest is licensed under PolyForm Shield 1.0.0 and is
# never an agentspec dependency: this image installs it as agentspec-kest's optional extra, with the
# agentspec-kest sidecar, into /opt/kest on a Python of its own (uv-managed, in /opt/python).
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
RUN uv sync --frozen --no-dev --no-editable --package agentspec-kest --extra kest --python 3.12 \
 && /opt/kest/bin/python -c 'import agentspec_kest, kest, regopy, cedarpy'

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    AGENTSPEC_ROOT=/app \
    PORT=8787 \
    HOME=/tmp \
    PLAYGROUND_WORK_DIR=/tmp/playground \
    LEDGER_PATH=/data/spend.json \
    KEST_SIDECAR=/opt/kest/bin/agentspec-kest
WORKDIR /app
COPY --from=deps /app /app
COPY --from=kest /opt/python /opt/python
COPY --from=kest /opt/kest /opt/kest
COPY packages/ts/agentspec/src packages/ts/agentspec/src
COPY packages/ts/agentspec/schema packages/ts/agentspec/schema
COPY packages/ts/adapter/src packages/ts/adapter/src
COPY packages/ts/adapter-claude-agent-sdk/src packages/ts/adapter-claude-agent-sdk/src
COPY packages/ts/adapter-deepagents/src packages/ts/adapter-deepagents/src
COPY packages/ts/adapter-pi/src packages/ts/adapter-pi/src
COPY packages/ts/kest/src packages/ts/kest/src
COPY playground/src playground/src
COPY registry registry
COPY examples/handlers.yaml examples/handlers.yaml
USER node
EXPOSE 8787
CMD ["node", "--conditions=agentspec-source", "playground/src/main.ts"]
