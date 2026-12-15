import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSupported,
  BindingError,
  deniedMessage,
  materializeSkills,
  selectModel,
  type CapabilityMatrix,
  type HarnessAdapter,
  type HarnessSession,
  type ModelOption,
  type ModelPreferences,
  type Reasoning,
  type ResolvedAgent,
  type SessionPlan,
  type ToolCallInfo,
} from '@agentspec/adapter';
import type { BaseLanguageModel } from '@langchain/core/language_models/base';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { isGraphBubbleUp, MemorySaver } from '@langchain/langgraph';
import { MCPAdapter } from '@langchain/mcp-adapters';
import { CompositeBackend, createDeepAgent, FilesystemBackend, StateBackend } from 'deepagents';
import { createMiddleware } from 'langchain';

export const HARNESS = 'deepagents';

/** A model a family maps to: a `provider:model` string for `initChatModel`, or a chat model instance. */
export type DeepAgentsModel = string | BaseLanguageModel;

export interface DeepAgentsAdapterOptions {
  /** Model families the host can serve, merged over {@link DEFAULT_MODELS}. */
  models?: Record<string, ModelOption<DeepAgentsModel>>;
  /** Force a model (for example a fake in tests). Recorded as a substitution and reported through `onNotice`. */
  model?: DeepAgentsModel;
  /**
   * Turn a chosen string model and the agent's reasoning level into what createDeepAgent
   * receives. The default leaves the string for deepagents to resolve and maps reasoning
   * to provider parameters through `initChatModel`.
   */
  resolveModel?: (model: string, reasoning: Reasoning | undefined) => DeepAgentsModel | Promise<DeepAgentsModel>;
  /** Operator-visible notices, such as a model substitution. Defaults to console.warn. */
  onNotice?: (message: string) => void;
}

/** Families served out of the box. Hosts override these with `models`. */
export const DEFAULT_MODELS: Record<string, ModelOption<DeepAgentsModel>> = {
  'claude-opus': { model: 'anthropic:claude-opus-5-5', contextWindow: 200_000 },
  'claude-sonnet': { model: 'anthropic:claude-sonnet-5', contextWindow: 200_000 },
  'claude-haiku': { model: 'anthropic:claude-haiku-4-5', contextWindow: 200_000 },
  'gpt-5': { model: 'openai:gpt-5', contextWindow: 400_000 },
};

const THINKING_BUDGET: Record<Reasoning, number> = { low: 2_048, medium: 8_192, high: 24_576, xhigh: 32_000 };

/** Default reasoning mapping: Anthropic extended thinking budgets, OpenAI reasoning effort. */
export async function defaultResolveModel(model: string, reasoning: Reasoning | undefined): Promise<DeepAgentsModel> {
  if (reasoning === undefined) return model;
  const { initChatModel } = await import('langchain/chat_models/universal');
  if (model.startsWith('anthropic:')) {
    return initChatModel(model, { thinking: { type: 'enabled', budget_tokens: THINKING_BUDGET[reasoning] }, maxTokens: THINKING_BUDGET[reasoning] + 8_192 });
  }
  if (model.startsWith('openai:')) {
    return initChatModel(model, { reasoning: { effort: reasoning === 'xhigh' ? 'high' : reasoning } });
  }
  return model;
}

export const capabilities: CapabilityMatrix = {
  prompt: { support: 'native', note: 'Passed as `systemPrompt`; deepagents adds its own base prompt after it.' },
  'model.prefer': { support: 'native', note: 'First family in the model table becomes the `model` (a `provider:model` string or instance).' },
  'model.reasoning': { support: 'native', note: 'Mapped to Anthropic thinking budgets or OpenAI reasoning effort by `resolveModel`.' },
  'model.min_context': { support: 'native', note: 'Families whose table entry has a smaller context window are skipped.' },
  params: { support: 'emulated', note: 'Validated by the core; reach tools and handlers through their context.' },
  'tools.function': { support: 'native', note: 'LangChain tools built from the JSON Schema and the host implementation.' },
  'tools.toolset': { support: 'native', note: 'Expanded by the core into function tools.' },
  'tools.agent': { support: 'emulated', note: 'A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name).' },
  'mcp.local': { support: 'native', note: 'Connected through `@langchain/mcp-adapters` (stdio).' },
  'mcp.remote': { support: 'native', note: 'Connected through `@langchain/mcp-adapters` (Streamable HTTP).' },
  'mcp.registered': { support: 'native', note: 'Resolved by the core to a local or remote server.' },
  'mcp.tool_allowlist': { support: 'native', note: 'Only listed tools are given to the agent; a listed tool the server lacks fails the session.' },
  skills: { support: 'native', note: 'Written to a directory mounted at `/skills/` and loaded by the deepagents skills middleware.' },
  'events.session': { support: 'emulated', note: 'Run by the core around the deep agent session.' },
  'events.turn': { support: 'emulated', note: 'Run by the core around each `invoke`.' },
  'events.tool': { support: 'native', note: 'A `wrapToolCall` middleware gates every tool call, including deepagents built-ins.' },
  'events.response': { support: 'emulated', note: 'Run by the core on the final message before it is returned.' },
  'events.extension': { support: 'emulated', note: 'Fired by the host with `session.dispatch`.' },
  'guards.ask': { support: 'emulated', note: 'Resolved by the host approver inside the middleware (no checkpoint interrupt).' },
  extensions: { support: 'emulated', note: 'Applied by the core (prompt appliers).' },
};

/** The harness name agent/v1 MCP tools get: `mcp__<server>__<tool>`. */
export function mcpToolName(server: string, toolName: string): string {
  return `mcp__${server}__${toolName}`;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : JSON.stringify(block))).join('\n');
  }
  return JSON.stringify(content);
}

/** The Deep Agents (LangChain deepagents, TypeScript) strategy. */
export class DeepAgentsAdapter implements HarnessAdapter {
  readonly id = HARNESS;
  readonly capabilities = capabilities;
  readonly #options: DeepAgentsAdapterOptions;

  constructor(options: DeepAgentsAdapterOptions = {}) {
    this.#options = options;
  }

  prepare(agent: ResolvedAgent): void {
    assertSupported(HARNESS, agent, capabilities);
    this.#choose(agent.model);
  }

  #choose(prefs: ModelPreferences | undefined) {
    return selectModel(prefs, { ...DEFAULT_MODELS, ...this.#options.models }, { harness: HARNESS, override: this.#options.model, defaultFamily: 'claude-sonnet' });
  }

  async createSession(plan: SessionPlan): Promise<HarnessSession> {
    const choice = this.#choose(plan.model);
    if (choice.substituted) (this.#options.onNotice ?? console.warn)(`[${HARNESS}] agent ${plan.agent.name}: model preferences replaced by the host's model override`);
    const model = typeof choice.model === 'string' ? await (this.#options.resolveModel ?? defaultResolveModel)(choice.model, plan.model?.reasoning) : choice.model;

    const names = new Map<string, ToolCallInfo>();
    const tools: StructuredToolInterface[] = plan.tools.map((bound) => {
      names.set(bound.name, { harnessName: bound.name, tool: bound.name, args: {} });
      return tool(async (args: Record<string, unknown>) => bound.invoke(args), {
        name: bound.name,
        description: bound.description,
        schema: bound.parameters as never,
      }) as unknown as StructuredToolInterface;
    });

    let mcp: MCPAdapter | undefined;
    let skillsDir: string | undefined;
    try {
      if (plan.mcp.length > 0) {
        mcp = new MCPAdapter({
          servers: Object.fromEntries(
            plan.mcp.map((server) => [
              server.name,
              server.transport === 'stdio'
                ? { transport: 'stdio' as const, command: server.command, args: server.args, env: { ...process.env, ...server.env } as Record<string, string> }
                : { transport: 'http' as const, url: server.url, headers: server.headers },
            ]),
          ),
          onConnectionError: 'throw',
          prefixToolNameWithServerName: false,
        });
        const toolsets = await mcp.listToolsets();
        for (const server of plan.mcp) {
          const published = toolsets[server.name] ?? [];
          const missing = (server.tools ?? []).filter((t) => !published.some((p) => p.name === t));
          if (missing.length > 0) throw new BindingError(`mcp server "${server.name}" does not publish ${missing.join(', ')}`);
          for (const t of published) {
            if (server.tools && !server.tools.includes(t.name)) continue;
            const harnessName = mcpToolName(server.name, t.name);
            names.set(harnessName, { harnessName, tool: t.name, mcp: server.name, args: {} });
            t.name = harnessName;
            tools.push(t as unknown as StructuredToolInterface);
          }
        }
      }

      let backend: CompositeBackend | undefined;
      if (plan.skills.length > 0) {
        skillsDir = await mkdtemp(join(tmpdir(), 'agentspec-skills-'));
        await materializeSkills(plan.skills, skillsDir);
        backend = new CompositeBackend(new StateBackend(), { '/skills/': new FilesystemBackend({ rootDir: skillsDir, virtualMode: true }) });
      }

      const gate = createMiddleware({
        name: 'AgentspecGuards',
        wrapToolCall: async (request, handler) => {
          const call = request.toolCall;
          const known = names.get(call.name);
          const info: ToolCallInfo = { ...(known ?? { harnessName: call.name, tool: call.name }), args: call.args };
          const before = await plan.gate.before(info);
          if (!before.allowed) {
            return new ToolMessage({ content: deniedMessage('before_tool_call', before.reason), tool_call_id: call.id ?? '', name: call.name, status: 'error' });
          }
          let result: Awaited<ReturnType<typeof handler>> | ToolMessage;
          try {
            result = await handler(request);
          } catch (error) {
            if (isGraphBubbleUp(error)) throw error;
            result = new ToolMessage({ content: (error as Error).message, tool_call_id: call.id ?? '', name: call.name, status: 'error' });
          }
          if (!(result instanceof ToolMessage)) return result;
          const after = await plan.gate.after(info, contentText(result.content), result.status === 'error');
          if (after.allowed) return result;
          return new ToolMessage({ content: deniedMessage('after_tool_call', after.reason), tool_call_id: call.id ?? '', name: call.name, status: 'error' });
        },
      });

      const agent = createDeepAgent({
        model: model as never,
        tools,
        systemPrompt: plan.prompt,
        middleware: [gate] as never,
        checkpointer: new MemorySaver(),
        name: plan.agent.name,
        ...(backend ? { backend, skills: ['/skills/'] } : {}),
      });
      const config = { configurable: { thread_id: plan.sessionId }, recursionLimit: 100 };
      const ownedMcp = mcp;
      const ownedSkills = skillsDir;
      return {
        async send(input: string) {
          const state = (await agent.invoke({ messages: [{ role: 'user', content: input }] } as never, config as never)) as { messages: BaseMessage[] };
          const last = state.messages.at(-1);
          return { text: last instanceof AIMessage || last ? contentText(last.content) : '' };
        },
        async close() {
          await ownedMcp?.close();
          if (ownedSkills) await rm(ownedSkills, { recursive: true, force: true });
        },
      };
    } catch (error) {
      await mcp?.close();
      if (skillsDir) await rm(skillsDir, { recursive: true, force: true });
      throw error;
    }
  }
}

/** Shorthand for `new DeepAgentsAdapter(options)`. */
export function deepAgentsAdapter(options: DeepAgentsAdapterOptions = {}): DeepAgentsAdapter {
  return new DeepAgentsAdapter(options);
}
