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
COPY playground/package.json playground/
# Only the runner's workspace and the workspaces it depends on; no install scripts run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --workspace=@agentspec/playground

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    AGENTSPEC_ROOT=/app \
    PORT=8787 \
    HOME=/tmp \
    PLAYGROUND_WORK_DIR=/tmp/playground \
    LEDGER_PATH=/data/spend.json
WORKDIR /app
COPY --from=deps /app /app
COPY packages/ts/agentspec/src packages/ts/agentspec/src
COPY packages/ts/agentspec/schema packages/ts/agentspec/schema
COPY packages/ts/adapter/src packages/ts/adapter/src
COPY packages/ts/adapter-claude-agent-sdk/src packages/ts/adapter-claude-agent-sdk/src
COPY packages/ts/adapter-deepagents/src packages/ts/adapter-deepagents/src
COPY packages/ts/adapter-pi/src packages/ts/adapter-pi/src
COPY playground/src playground/src
COPY registry registry
COPY examples/handlers.yaml examples/handlers.yaml
USER node
EXPOSE 8787
CMD ["node", "--conditions=agentspec-source", "playground/src/main.ts"]
