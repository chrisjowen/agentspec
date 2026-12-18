import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSupported,
  BindingError,
  checkParts,
  deniedMessage,
  fileParts,
  materializeSkills,
  MediaError,
  selectModel,
  stdioEnvironment,
  type BoundTool,
  type CapabilityMatrix,
  type CrewCapabilities,
  type HarnessAdapter,
  type HarnessSession,
  type IoSpec,
  type ModelOption,
  type ModelPreferences,
  type Part,
  type Reasoning,
  type ResolvedAgent,
  type SessionPlan,
  type SubAgentPlan,
  type ToolCallGate,
  type ToolCallInfo,
} from '@crewcompose/adapter';
import type { BaseLanguageModel } from '@langchain/core/language_models/base';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface } from '@langchain/core/tools';
import { Command, isGraphBubbleUp, MemorySaver } from '@langchain/langgraph';
import { MCPAdapter } from '@langchain/mcp-adapters';
import { CompositeBackend, createDeepAgent, FilesystemBackend, StateBackend, type SubAgent } from 'deepagents';
import { createMiddleware } from 'langchain';
import { fromBlocks, hasMedia, MEDIA_BLOCKS, toBlocks, type Block } from './media.ts';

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
  'model.fallback': { support: 'unsupported', note: "Not mapped yet: failed model calls are not reported to the runtime, so a declared fallback is refused." },
  'model.context': { support: 'unsupported', note: "Not mapped yet: Deep Agents' summarisation middleware is not driven by `model.context`, so a declared policy is refused." },
  params: { support: 'emulated', note: 'Validated by the core; reach tools and handlers through their context.' },
  'tools.function': { support: 'native', note: 'LangChain tools built from the JSON Schema and the host implementation.' },
  'tools.toolset': { support: 'native', note: 'Expanded by the core into function tools.' },
  'tools.agent': { support: 'emulated', note: 'A tool that runs the sub-agent as its own deep agent session (not the `task` tool, so guards match the tool name).' },
  'tools.remote': { support: 'emulated', note: 'A LangChain tool the core binds to the remote agent (A2A, MCP or HTTP).' },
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
  'limits.steps': { support: 'unsupported', note: "Not mapped yet: LangGraph's recursion limit is not driven by `max_steps`, so a declared one is refused." },
  'limits.tokens': { support: 'unsupported', note: "Not mapped yet: token usage is not reported to the runtime, so declared token limits are refused." },
  extensions: { support: 'emulated', note: 'Applied by the core (prompt appliers).' },
  memory: { support: 'emulated', note: 'Recall and remember tools and automatic recall into the turn input, run by the core.' },
  knowledge: { support: 'emulated', note: 'Search tools and automatic recall into the turn input, run by the core.' },
  'sessions.resume': { support: 'emulated', note: 'The core puts the stored turns in the system prompt.' },
  'workspace.fs': { support: 'emulated', note: "The core's workspace guard checks every tool call's path arguments in the middleware; the deepagents file tools work on an in-memory filesystem, not the host's." },
  'workspace.network': { support: 'emulated', note: "The core's workspace guard checks every tool call's URL arguments in the middleware." },
  'output.json': { support: 'emulated', note: 'The core adds a `respond` tool whose parameters are the schema, then validates the value and retries.' },
  'output.ui': { support: 'emulated', note: 'The core adds a `respond` tool for the ui@1 library\'s tree; the tree reaches the host unchanged.' },
  'io.input.image': { support: 'native', note: 'Sent as a LangChain standard `image` content block (base64 and MIME type), in turns and tool results.' },
  'io.input.audio': { support: 'native', note: 'Sent as a standard `audio` content block; the chosen model must accept audio.' },
  'io.input.video': { support: 'native', note: 'Sent as a standard `video` content block; the chosen model must accept video.' },
  'io.input.file': { support: 'native', note: 'Sent as a standard `file` content block (for example a PDF); the chosen model must accept the type.' },
  'io.output.image': { support: 'native', note: "Read from the final AI message's standard `image` content blocks." },
  'io.output.audio': { support: 'native', note: "Read from the final AI message's standard `audio` content blocks." },
  'io.output.video': { support: 'native', note: "Read from the final AI message's standard `video` content blocks." },
  'io.output.file': { support: 'native', note: "Read from the final AI message's standard `file` content blocks." },
};

/** What Deep Agents does for a crew: delegates run as `task` sub-agents of the lead. */
export const crewCapabilities: CrewCapabilities = {
  native_subagents: true,
  parallel_sessions: true,
  structured_output: true,
  streaming: false,
  cost_reporting: false,
  delegate_usage_reporting: false,
};

/** The deepagents tool that runs a sub-agent. */
export const TASK_TOOL = 'task';

/** The harness name agent/v1 MCP tools get: `mcp__<server>__<tool>`. */
export function mcpToolName(server: string, toolName: string): string {
  return `mcp__${server}__${toolName}`;
}

/** The tool message a tool call produced: the message itself, or the one inside a `Command` update (deepagents' `task` returns one). */
function toolMessageOf(result: unknown): ToolMessage | undefined {
  if (result instanceof ToolMessage) return result;
  if (result instanceof Command) {
    const messages = (result.update as { messages?: unknown[] } | undefined)?.messages ?? [];
    return messages.find((m): m is ToolMessage => m instanceof ToolMessage);
  }
  return undefined;
}

/** The same result with its tool message replaced. */
function withToolMessage(result: unknown, message: ToolMessage): unknown {
  if (!(result instanceof Command)) return message;
  const update = result.update as { messages?: unknown[] };
  return new Command({ ...result, update: { ...update, messages: (update.messages ?? []).map((m) => (m instanceof ToolMessage ? message : m)) } } as never);
}

/** LangChain tools for bound agent/v1 tools, recording each one's guard name. A result with files is a content block array. */
function langchainTools(bound: readonly BoundTool[], names: Map<string, ToolCallInfo>): StructuredToolInterface[] {
  return bound.map((b) => {
    names.set(b.name, { harnessName: b.name, tool: b.name, args: {} });
    const run = async (args: Record<string, unknown>) => {
      const parts = await b.invokeParts(args);
      return fileParts(parts).length > 0 ? toBlocks(parts) : textOfParts(parts);
    };
    return tool(run, { name: b.name, description: b.description, schema: b.parameters as never }) as unknown as StructuredToolInterface;
  });
}

const textOfParts = (parts: readonly Part[]) => parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');

/** A tool message's content as standard blocks. */
function blocksOf(message: ToolMessage | BaseMessage): Block[] {
  return message.contentBlocks as unknown as Block[];
}

/**
 * The middleware that reports every tool call to a session's guards. For the lead, a
 * `task` call to a crew delegate is reported under the delegate's name and runs the
 * crew's delegation gate around the sub-agent.
 */
function guardMiddleware(gate: ToolCallGate, names: Map<string, ToolCallInfo>, io: IoSpec, subagents: readonly SubAgentPlan[] = []) {
  return createMiddleware({
    name: 'CrewComposeGuards',
    wrapToolCall: async (request, handler) => {
      const call = request.toolCall;
      const args = call.args as Record<string, unknown>;
      const sub = call.name === TASK_TOOL ? subagents.find((s) => s.name === args.subagent_type) : undefined;
      const known = names.get(call.name);
      const info: ToolCallInfo = sub ? { harnessName: call.name, tool: sub.name, args } : { ...(known ?? { harnessName: call.name, tool: call.name }), args };
      const message = (content: string, status: 'success' | 'error') => new ToolMessage({ content, tool_call_id: call.id ?? '', name: call.name, status });
      const before = await gate.before(info);
      if (!before.allowed) return message(deniedMessage('before_tool_call', before.reason), 'error');
      const task = String(args.description ?? '');
      if (sub) {
        const delegation = await sub.delegation.before(task);
        if (!delegation.allowed) return message(delegation.reason ?? 'denied', 'error');
      }
      let result: unknown;
      try {
        result = await handler(request);
      } catch (error) {
        if (isGraphBubbleUp(error)) throw error;
        result = message((error as Error).message, 'error');
      }
      let reply = toolMessageOf(result);
      if (!reply) return result as never;
      if (sub) {
        const after = await sub.delegation.after(task, contentText(reply.content));
        if (!after.allowed || after.text !== contentText(reply.content)) {
          reply = message(after.text, after.allowed ? 'success' : 'error');
          result = withToolMessage(result, reply);
        }
      }
      // Files in any tool's result (MCP, built-ins) reach the model only if io.input accepts them.
      const parts = hasMedia(blocksOf(reply)) ? fromBlocks(blocksOf(reply)) : [];
      const refused = checkParts({ ...io.input, text: true }, parts, `tool "${info.tool}" result (io.input)`);
      if (refused.length > 0) {
        reply = message(`error: ${new MediaError(refused).message}`, 'error');
        result = withToolMessage(result, reply);
      }
      const after = await gate.after(info, contentText(reply.content), reply.status === 'error', refused.length > 0 ? [] : parts);
      if (after.allowed) return result as never;
      return withToolMessage(result, message(deniedMessage('after_tool_call', after.reason), 'error')) as never;
    },
  });
}

/** Text of message content. Media blocks are not text: they travel as parts. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((block) => !MEDIA_BLOCKS.has(block?.type)).map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : JSON.stringify(block))).join('\n');
  }
  return JSON.stringify(content);
}

/** The Deep Agents (LangChain deepagents, TypeScript) strategy. */
export class DeepAgentsAdapter implements HarnessAdapter {
  readonly id = HARNESS;
  readonly capabilities = capabilities;
  readonly crew = crewCapabilities;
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

  async #model(plan: SessionPlan): Promise<DeepAgentsModel> {
    const choice = this.#choose(plan.model);
    plan.fallback.current = choice.family;
    if (choice.substituted) (this.#options.onNotice ?? console.warn)(`[${HARNESS}] agent ${plan.agent.name}: model preferences replaced by the host's model override`);
    return typeof choice.model === 'string' ? await (this.#options.resolveModel ?? defaultResolveModel)(choice.model, plan.model?.reasoning) : choice.model;
  }

  /** A crew delegate as a deepagents sub-agent: its own prompt, model and tools, gated by its own guards. */
  async #subagent(sub: SubAgentPlan): Promise<SubAgent> {
    const names = new Map<string, ToolCallInfo>();
    return {
      name: sub.name,
      description: sub.description,
      systemPrompt: sub.plan.prompt,
      tools: langchainTools(sub.plan.tools, names) as never,
      model: (await this.#model(sub.plan)) as never,
      middleware: [guardMiddleware(sub.plan.gate, names, sub.plan.agent.io)] as never,
    };
  }

  async createSession(plan: SessionPlan): Promise<HarnessSession> {
    const model = await this.#model(plan);
    const names = new Map<string, ToolCallInfo>();
    const tools = langchainTools(plan.tools, names);
    const subagents = await Promise.all(plan.subagents.map((sub) => this.#subagent(sub)));

    let mcp: MCPAdapter | undefined;
    let skillsDir: string | undefined;
    try {
      if (plan.mcp.length > 0) {
        mcp = new MCPAdapter({
          servers: Object.fromEntries(
            plan.mcp.map((server) => [
              server.name,
              server.transport === 'stdio'
                ? { transport: 'stdio' as const, command: server.command, args: server.args, env: stdioEnvironment(server.env), ...(server.cwd ? { cwd: server.cwd } : {}) }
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
        skillsDir = await mkdtemp(join(tmpdir(), 'crewcompose-skills-'));
        await materializeSkills(plan.skills, skillsDir);
        backend = new CompositeBackend(new StateBackend(), { '/skills/': new FilesystemBackend({ rootDir: skillsDir, virtualMode: true }) });
      }

      const gate = guardMiddleware(plan.gate, names, plan.agent.io, plan.subagents);

      const agent = createDeepAgent({
        model: model as never,
        tools,
        systemPrompt: plan.prompt,
        middleware: [gate] as never,
        checkpointer: new MemorySaver(),
        name: plan.agent.name,
        ...(subagents.length > 0 ? { subagents } : {}),
        ...(backend ? { backend, skills: ['/skills/'] } : {}),
      });
      const config = { configurable: { thread_id: plan.sessionId }, recursionLimit: 100 };
      const ownedMcp = mcp;
      const ownedSkills = skillsDir;
      /** One turn: the final message's text, and its parts when it has media blocks. */
      const turn = async (content: string | Block[]) => {
        const state = (await agent.invoke({ messages: [{ role: 'user', content }] } as never, config as never)) as { messages: BaseMessage[] };
        const last = state.messages.at(-1);
        if (!last) return { text: '' };
        if (last instanceof AIMessage && hasMedia(blocksOf(last))) {
          const parts = fromBlocks(blocksOf(last));
          return { text: textOfParts(parts), parts };
        }
        return { text: contentText(last.content) };
      };
      return {
        send: (input: string) => turn(input),
        sendParts: (parts: Part[]) => turn(toBlocks(parts)),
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
