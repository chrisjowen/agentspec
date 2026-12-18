import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createWorkflowCrew,
  FileStateStore,
  type AgentContext,
  type CrewActivity,
  type HarnessAdapter,
  type HarnessSession,
  type HumanChannel,
  type WorkflowCrew,
} from '@crewcompose/adapter';
import { ClaudeAgentSdkAdapter } from '@crewcompose/adapter-claude-agent-sdk';
import { Ledger } from '@crewcompose/playground/ledger';
import { findModel } from '@crewcompose/playground/models';
import { MeteringProxy } from '@crewcompose/playground/proxy';
import type { RegistryResolver } from 'crewcompose';
import { firstmateHandlers } from './handlers.ts';

export interface FirstmateOptions {
  /** The crew file (examples/firstmate/crew.yaml). */
  crewPath: string;
  registry: RegistryResolver;
  /** The crew's own home: `data/backlog.md`, `state/`, `logs/`, `asks/`, `inbox/`. */
  home: string;
  /** The main checkout of the repository the crew works on, and its short name. */
  repo: string;
  repoName: string;
  /** The treehouse pool root for the crew's worktrees. */
  pool: string;
  /** The OpenRouter key. Only the metering proxy holds it; harnesses get a per-session token. */
  apiKey: string;
  /** The UTC-day spend cap on that key, in USD. The proxy refuses every model call past it. */
  capUsd: number;
  human: HumanChannel;
  /** OpenRouter model ids for workers and for the mate. */
  workerModel?: string;
  mateModel?: string;
  onEvent?: (event: CrewActivity) => void;
  /** Builds a session's harness; the default is the Claude Agent SDK through the proxy. */
  harness?: (context: AgentContext, proxy: { base: string; token: string; model: string }) => HarnessAdapter;
}

/** The running Firstmate: the crew, its metering proxy and ledger, and what each instance spent. */
export interface Firstmate {
  crew: WorkflowCrew;
  ledger: Ledger;
  proxy: MeteringProxy;
  /** Model spend the proxy metered, by workflow instance key. */
  spend: Map<string, number>;
  /** Where each agent session's tool calls and turns are traced (JSON Lines, by instance key). */
  tracePath: string;
  close(): Promise<void>;
}

const TRACED = ['before_turn', 'before_tool_call', 'after_tool_call', 'before_response'];

/** A value cut to a size a trace line can carry. */
function clip(value: unknown, max = 2000): unknown {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined || text.length <= max) return value;
  return `${text.slice(0, max)}… (${text.length} chars)`;
}

/** The Claude Agent SDK, its model calls sent through the metering proxy with a session token. */
export function claudeHarness(context: AgentContext, proxy: { base: string; token: string; model: string }, scratch: string): HarnessAdapter {
  const worker = context.kind === 'template';
  const home = join(scratch, `${context.name}-${context.key || 'probe'}`);
  mkdirSync(home, { recursive: true });
  return new ClaudeAgentSdkAdapter({
    model: proxy.model,
    builtinTools: worker ? ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'] : [],
    cwd: context.cwd ?? home,
    maxTurns: worker ? 80 : 6,
    onNotice: () => {},
    sdkOptions: {
      // The agent's guards are the whole policy: they decide every tool call in Claude Code's
      // PreToolUse hook (a deny still stops the call). Without an explicit mode Claude Code
      // starts in auto mode, whose classifier can refuse a call the guards allowed.
      ...(worker ? { permissionMode: 'bypassPermissions' as const, allowDangerouslySkipPermissions: true } : {}),
      // A clean environment: nothing of the host's reaches Claude Code but these.
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: home,
        TMPDIR: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: `${proxy.base}/anthropic`,
        ANTHROPIC_AUTH_TOKEN: proxy.token,
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: proxy.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: proxy.model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: proxy.model,
        ANTHROPIC_SMALL_FAST_MODEL: proxy.model,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        DISABLE_TELEMETRY: '1',
        DISABLE_ERROR_REPORTING: '1',
      },
    },
  });
}

/**
 * Start the Firstmate crew: a metering proxy to OpenRouter with a persistent daily ledger, a
 * harness per agent session (each with its own proxy token, its spend metered per instance),
 * the crew's handlers, and a durable file store under the home.
 */
export async function startFirstmate(options: FirstmateOptions): Promise<Firstmate> {
  const workerModel = findModel(options.workerModel ?? 'anthropic/claude-sonnet-5.5');
  const mateModel = findModel(options.mateModel ?? 'anthropic/claude-haiku-5.5');
  if (!workerModel || !mateModel) throw new Error('the worker and mate models must be ones the metering proxy serves (playground/src/models.ts)');
  const logs = join(options.home, 'logs');
  mkdirSync(logs, { recursive: true });
  const ledger = new Ledger({ capUsd: options.capUsd, path: join(options.home, 'state', 'ledger.json') });
  const proxy = new MeteringProxy({ apiKey: options.apiKey, ledger, maxOutputTokens: 16_384 });
  const base = await proxy.listen();

  const spend = new Map<string, number>();
  const worktrees = new Map<string, string>();
  const sessions = new Map<string, { key: string; agent: string }>();
  const tracePath = join(logs, 'trace.jsonl');
  const scratch = join(options.home, 'scratch');
  const adapter = (context: AgentContext): HarnessAdapter => {
    const model = context.kind === 'template' ? workerModel : mateModel;
    const metered = { total: 0 };
    const token = proxy.register({
      model,
      onUsage: (usage) => {
        metered.total += usage.costUsd;
        if (context.key) spend.set(context.key, (spend.get(context.key) ?? 0) + usage.costUsd);
      },
    });
    const inner = (options.harness ?? ((c, p) => claudeHarness(c, p, scratch)))(context, { base, token, model: model.id });
    return {
      id: inner.id,
      capabilities: inner.capabilities,
      crew: { ...inner.crew, cost_reporting: true },
      prepare: (agent) => inner.prepare(agent),
      async createSession(plan) {
        if (context.cwd) worktrees.set(plan.sessionId, context.cwd);
        sessions.set(plan.sessionId, { key: context.key, agent: context.name });
        const session = await inner.createSession(plan);
        // Report each turn's cost as the proxy metered it, not as the harness guessed it.
        const wrapped: HarnessSession = {
          async send(input) {
            const before = metered.total;
            const turn = await session.send(input);
            return { text: turn.text, costUsd: metered.total - before };
          },
          close: async () => {
            worktrees.delete(plan.sessionId);
            proxy.unregister(token);
            await session.close();
          },
        };
        return wrapped;
      },
    };
  };

  const timeline = join(logs, 'timeline.jsonl');
  const crew = await createWorkflowCrew(options.crewPath, {
    adapter,
    registry: options.registry,
    handlers: firstmateHandlers({ statusLog: join(logs, 'status.log'), worktreeOf: (id) => worktrees.get(id) }),
    human: options.human,
    store: new FileStateStore(join(options.home, 'state', 'workflows')),
    params: {
      home: options.home,
      repo: options.repo,
      repo_name: options.repoName,
      pool: options.pool,
      backlog: join(options.home, 'data', 'backlog.md'),
    },
    onEvent: (event) => {
      appendFileSync(timeline, `${JSON.stringify(event)}\n`);
      options.onEvent?.(event);
    },
    // Each agent session's turns and tool calls, with the guards' verdicts: the workers' trace.
    observe: (trace) => {
      const session = sessions.get(trace.event.session.id);
      if (!session || !TRACED.includes(trace.event.name)) return;
      const data = trace.event.data;
      const entry = {
        at: new Date().toISOString(),
        key: session.key,
        agent: session.agent,
        event: trace.event.name,
        ...(trace.event.tool ? { tool: trace.event.tool } : {}),
        verdict: trace.decision.verdict,
        ...(trace.decision.reason ? { reason: trace.decision.reason } : {}),
        ...(data.input !== undefined ? { input: clip(data.input) } : {}),
        ...(data.args !== undefined ? { args: clip(data.args) } : {}),
        ...(data.result !== undefined ? { result: clip(data.result), error: data.isError === true } : {}),
        ...(data.response !== undefined ? { response: clip(data.response) } : {}),
      };
      appendFileSync(tracePath, `${JSON.stringify(entry)}\n`);
    },
  });
  await crew.start();
  return {
    crew,
    ledger,
    proxy,
    spend,
    tracePath,
    async close() {
      await crew.stop();
      await proxy.close();
    },
  };
}
