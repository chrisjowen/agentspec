import { join } from 'node:path';
import type { HarnessAdapter } from '@crewcompose/adapter';
import { ClaudeAgentSdkAdapter } from '@crewcompose/adapter-claude-agent-sdk';
import { DeepAgentsAdapter } from '@crewcompose/adapter-deepagents';
import { PiAdapter } from '@crewcompose/adapter-pi';
import type { Model } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ChatOpenAI } from '@langchain/openai';
import type { PlaygroundModel } from './models.ts';

export const HARNESSES = ['claude-agent-sdk', 'pi', 'deepagents'] as const;
export type HarnessId = (typeof HARNESSES)[number];

export function isHarness(value: unknown): value is HarnessId {
  return HARNESSES.includes(value as HarnessId);
}

/** What a harness needs to run one agent in a playground session. */
export interface HarnessContext {
  /** The metering proxy's base URL. */
  proxy: string;
  /** The session's proxy token: all a harness ever holds in place of an OpenRouter key. */
  token: string;
  model: PlaygroundModel;
  /** The session's own scratch directory: the harness's working directory and home. */
  workDir: string;
}

/** Builds the adapter one agent runs on. Tests swap in scripted adapters. */
export type AdapterFactory = (harness: HarnessId, context: HarnessContext) => HarnessAdapter;

const quiet = () => {};

/** Pi's description of an OpenRouter model, pointed at the proxy. */
async function piModel(runtime: ModelRuntime, context: HarnessContext): Promise<Model<any>> {
  const known = runtime.getModel('openrouter', context.model.id) as Model<any> | undefined;
  const base: Model<any> = known ?? {
    id: context.model.id,
    name: context.model.label,
    api: 'openai-completions',
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: context.model.input, output: context.model.output, cacheRead: 0, cacheWrite: 0 },
    contextWindow: context.model.contextWindow,
    maxTokens: 8192,
  };
  return { ...base, baseUrl: base.api === 'anthropic-messages' ? `${context.proxy}/anthropic` : `${context.proxy}/openai` };
}

/** The real harnesses, each sending its model calls through the metering proxy. */
export const liveAdapter: AdapterFactory = (harness, context) => {
  if (harness === 'claude-agent-sdk') {
    const id = context.model.id;
    return new ClaudeAgentSdkAdapter({
      model: id,
      // Only the Skill tool, so the agent can open its skills; the sandbox denies the rest.
      builtinTools: ['Skill'],
      cwd: context.workDir,
      maxTurns: 12,
      onNotice: quiet,
      sdkOptions: {
        // A clean environment: nothing of the runner's reaches Claude Code but these.
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: context.workDir,
          TMPDIR: context.workDir,
          CLAUDE_CONFIG_DIR: join(context.workDir, '.claude'),
          ANTHROPIC_BASE_URL: `${context.proxy}/anthropic`,
          ANTHROPIC_AUTH_TOKEN: context.token,
          ANTHROPIC_API_KEY: '',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: id,
          ANTHROPIC_DEFAULT_SONNET_MODEL: id,
          ANTHROPIC_DEFAULT_OPUS_MODEL: id,
          ANTHROPIC_SMALL_FAST_MODEL: id,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
          DISABLE_TELEMETRY: '1',
          DISABLE_ERROR_REPORTING: '1',
        },
      },
    });
  }
  if (harness === 'pi') return piAdapter(context);
  return new DeepAgentsAdapter({
    model: new ChatOpenAI({ model: context.model.id, apiKey: context.token, maxRetries: 1, configuration: { baseURL: `${context.proxy}/openai` } }),
    onNotice: quiet,
  });
};

/**
 * Pi takes its model as an object from its model runtime, so the adapter is built on
 * the first session, once the runtime (holding only the session's proxy token) exists.
 */
function piAdapter(context: HarnessContext): HarnessAdapter {
  const probe = new PiAdapter({ onNotice: quiet });
  let adapter: Promise<PiAdapter> | undefined;
  const build = async () => {
    const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    await runtime.setRuntimeApiKey('openrouter', context.token);
    return new PiAdapter({ model: await piModel(runtime, context), modelRuntime: runtime, cwd: context.workDir, onNotice: quiet });
  };
  return {
    id: probe.id,
    capabilities: probe.capabilities,
    crew: probe.crew,
    // The model is the playground's choice, so only the parts the file uses are checked here.
    prepare: (agent) => new PiAdapter({ model: {} as Model<any>, onNotice: quiet }).prepare(agent),
    async createSession(plan) {
      adapter ??= build();
      return (await adapter).createSession(plan);
    },
  };
}
