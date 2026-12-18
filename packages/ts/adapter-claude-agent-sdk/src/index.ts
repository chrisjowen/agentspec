import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSupported,
  BindingError,
  checkParts,
  deniedMessage,
  materializeSkills,
  selectModel,
  type BoundTool,
  type CapabilityMatrix,
  type CrewCapabilities,
  type HarnessAdapter,
  type HarnessSession,
  type IoDirection,
  MediaError,
  type ModelOption,
  type ModelPreferences,
  type Part,
  type ResolvedAgent,
  type SessionPlan,
  type SubAgentPlan,
  type ToolArguments,
  type ToolCallGate,
  type ToolCallInfo,
} from '@crewcompose/adapter';
import {
  query,
  type AgentDefinition,
  type HookCallback,
  type McpServerConfig,
  type Options,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnedProcess,
  type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { contentText, mcpContent, responseBlocks, responseFiles, userContent } from './media.ts';

export const HARNESS = 'claude-agent-sdk';

export interface ClaudeAgentSdkAdapterOptions {
  /** Model families the host can serve, merged over {@link DEFAULT_MODELS}. Values are Claude Code model names or aliases. */
  models?: Record<string, ModelOption<string>>;
  /** Force a Claude Code model name. Recorded as a substitution and reported through `onNotice`. */
  model?: string;
  /** Claude Code built-in tools to enable (Read, Bash, ...). Default: none, so the agent has only its own tools. */
  builtinTools?: string[];
  /** Working directory for the Claude Code process. */
  cwd?: string;
  /** Limit on model turns per user turn. */
  maxTurns?: number;
  /** Passed through to the SDK: the Claude Code executable, and a custom spawner (used by the offline tests). */
  pathToClaudeCodeExecutable?: string;
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
  /** Extra SDK options merged last (env, stderr, settings, ...). */
  sdkOptions?: Partial<Options>;
  /** How long to wait for MCP servers to connect before checking their allow-lists, in ms. Default 30000. */
  mcpConnectTimeoutMs?: number;
  /** Operator-visible notices, such as a model substitution. Defaults to console.warn. */
  onNotice?: (message: string) => void;
}

/** Families served out of the box: Claude Code's model aliases. */
export const DEFAULT_MODELS: Record<string, ModelOption<string>> = {
  'claude-opus': { model: 'opus', contextWindow: 200_000 },
  'claude-sonnet': { model: 'sonnet', contextWindow: 200_000 },
  'claude-haiku': { model: 'haiku', contextWindow: 200_000 },
};

/** The in-process MCP server that carries the agent's function and agent tools. */
export const TOOLS_SERVER = 'agent_tools';

export const capabilities: CapabilityMatrix = {
  prompt: { support: 'native', note: "Passed as `systemPrompt` (replaces Claude Code's default prompt)." },
  'model.prefer': { support: 'native', note: 'First Claude family becomes the `model` alias (`opus`, `sonnet`, `haiku`); other families are refused.' },
  'model.reasoning': { support: 'native', note: 'Passed as `effort`.' },
  'model.min_context': { support: 'native', note: 'Families whose table entry has a smaller context window are skipped.' },
  'model.fallback': { support: 'unsupported', note: "Not mapped yet: the SDK's own model fallback is not driven by `model.fallback`, so a declared one is refused." },
  'model.context': { support: 'unsupported', note: "Not mapped yet: the SDK compacts on its own, so a declared context policy is refused rather than overridden silently." },
  params: { support: 'emulated', note: 'Validated by the core; reach tools and handlers through their context.' },
  'tools.function': { support: 'native', note: `Served by an in-process SDK MCP server (\`${TOOLS_SERVER}\`) with the exact JSON Schema.` },
  'tools.toolset': { support: 'native', note: 'Expanded by the core into function tools.' },
  'tools.agent': { support: 'emulated', note: 'A tool that runs the sub-agent in its own SDK session (not an `agents` definition, so guards match the tool name).' },
  'tools.remote': { support: 'emulated', note: `A tool on the \`${TOOLS_SERVER}\` server that the core binds to the remote agent (A2A, MCP or HTTP).` },
  'mcp.local': { support: 'native', note: 'Passed in `mcpServers` (stdio).' },
  'mcp.remote': { support: 'native', note: 'Passed in `mcpServers` (http).' },
  'mcp.registered': { support: 'native', note: 'Resolved by the core to a local or remote server.' },
  'mcp.tool_allowlist': { support: 'emulated', note: 'Unlisted tools are denied in PreToolUse (Claude Code has no per-server tool filter); listed tools are checked with `mcpServerStatus()` at session start.' },
  skills: { support: 'native', note: 'Packaged as a local plugin (`plugins`) with `settingSources: []`, so only the agent\'s skills load.' },
  'events.session': { support: 'emulated', note: 'Run by the core around the SDK session.' },
  'events.turn': { support: 'emulated', note: 'Run by the core around each streamed user message.' },
  'events.tool': { support: 'native', note: 'PreToolUse (permissionDecision allow/deny) and PostToolUse (updated tool output) hook callbacks.' },
  'events.response': { support: 'emulated', note: 'Run by the core on the `result` text before it is returned.' },
  'events.extension': { support: 'emulated', note: 'Fired by the host with `session.dispatch`.' },
  'guards.ask': { support: 'emulated', note: 'Resolved by the host approver inside the PreToolUse callback.' },
  'limits.steps': { support: 'unsupported', note: "Not mapped yet: the SDK's `maxTurns` is not driven by `max_steps`, so a declared one is refused." },
  'limits.tokens': { support: 'unsupported', note: "Not mapped yet: token usage is not reported per call, so declared token limits are refused." },
  extensions: { support: 'emulated', note: 'Applied by the core (prompt appliers).' },
  memory: { support: 'emulated', note: 'Recall and remember tools and automatic recall into the turn input, run by the core.' },
  knowledge: { support: 'emulated', note: 'Search tools and automatic recall into the turn input, run by the core.' },
  'sessions.resume': { support: 'emulated', note: 'The core puts the stored turns in the system prompt.' },
  'workspace.fs': { support: 'emulated', note: "The core's workspace guard checks every tool call's path arguments in PreToolUse, Claude Code's file tools included; Bash is denied while a required workspace applies." },
  'workspace.network': { support: 'emulated', note: "The core's workspace guard checks every tool call's URL arguments in PreToolUse, WebFetch included." },
  'output.json': { support: 'emulated', note: 'The core adds a `respond` tool whose parameters are the schema, then validates the value and retries.' },
  'output.ui': { support: 'emulated', note: 'The core adds a `respond` tool for the ui@1 library\'s tree; the tree reaches the host unchanged.' },
  'io.input.image': { support: 'native', note: 'JPEG, PNG, GIF and WebP as `image` blocks in the user message; tool results return them as MCP `image` content.' },
  'io.input.audio': { support: 'unsupported', note: 'Claude Code passes no audio to the model.' },
  'io.input.video': { support: 'unsupported', note: 'Claude Code passes no video to the model.' },
  'io.input.file': { support: 'native', note: 'PDF and text files as `document` blocks in the user message; tool results carry images only.' },
  'io.output.image': { support: 'unsupported', note: 'Claude Code answers with text only.' },
  'io.output.audio': { support: 'unsupported', note: 'Claude Code answers with text only.' },
  'io.output.video': { support: 'unsupported', note: 'Claude Code answers with text only.' },
  'io.output.file': { support: 'unsupported', note: 'Claude Code answers with text only.' },
};

/** The path and URL arguments of Claude Code's built-in tools, for the workspace guard. Bash cannot be checked. */
export const builtinToolArguments: Record<string, ToolArguments> = {
  Read: { paths: { file_path: 'read' } },
  Write: { paths: { file_path: 'write' } },
  Edit: { paths: { file_path: 'write' } },
  MultiEdit: { paths: { file_path: 'write' } },
  NotebookEdit: { paths: { notebook_path: 'write' } },
  Glob: { paths: { path: 'read' } },
  Grep: { paths: { path: 'read' } },
  LS: { paths: { path: 'read' } },
  WebFetch: { urls: ['url'] },
  Bash: { unbounded: true },
};

/**
 * What the Claude Agent SDK does for a crew: delegates run as `agents` sub-agents of the
 * lead (through Claude Code's Agent tool), and each turn reports its cost.
 */
export const crewCapabilities: CrewCapabilities = {
  native_subagents: true,
  parallel_sessions: true,
  structured_output: true,
  streaming: false,
  cost_reporting: true,
  // The SDK reports total_cost_usd for the lead's whole turn, not a native delegate's own share.
  delegate_usage_reporting: false,
};

/** Claude Code's tool for running a sub-agent (`Task` in older releases). */
export const AGENT_TOOLS = ['Agent', 'Task'];

/** The name a crew delegate's tool gets on the in-process server: `<delegate>__<tool>`. */
export function delegateToolName(delegate: string, toolName: string): string {
  return `${delegate}__${toolName}`;
}

/** Claude Code's name for an MCP tool. */
export function mcpToolName(server: string, toolName: string): string {
  return `mcp__${server}__${toolName}`;
}

/** An MCP server, in process, that lists the bound tools with their exact JSON Schemas. Images in a result are MCP `image` content. */
export function toolsServer(tools: readonly BoundTool[]): Server {
  const server = new Server({ name: TOOLS_SERVER, version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: {}, ...t.parameters } as never })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const bound = tools.find((t) => t.name === request.params.name);
    if (!bound) return { content: [{ type: 'text', text: `unknown tool ${request.params.name}` }], isError: true };
    try {
      return { content: mcpContent(bound.name, await bound.invokeParts((request.params.arguments ?? {}) as Record<string, unknown>)) as never };
    } catch (error) {
      return { content: [{ type: 'text', text: `error: ${(error as Error).message}` }], isError: true };
    }
  });
  return server;
}

/** An async queue of user messages: the SDK's streaming input. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  readonly #items: SDKUserMessage[] = [];
  #wake: (() => void) | undefined;
  #closed = false;

  push(content: SDKUserMessage['message']['content']): void {
    this.#items.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null } as SDKUserMessage);
    this.#wake?.();
  }

  close(): void {
    this.#closed = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const item = this.#items.shift();
      if (item) {
        yield item;
        continue;
      }
      if (this.#closed) return;
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = undefined;
    }
  }
}

/** The Claude Agent SDK (TypeScript) strategy. */
export class ClaudeAgentSdkAdapter implements HarnessAdapter {
  readonly id = HARNESS;
  readonly capabilities = capabilities;
  readonly crew = crewCapabilities;
  readonly toolArguments = builtinToolArguments;
  readonly #options: ClaudeAgentSdkAdapterOptions;

  constructor(options: ClaudeAgentSdkAdapterOptions = {}) {
    this.#options = options;
  }

  prepare(agent: ResolvedAgent): void {
    assertSupported(HARNESS, agent, capabilities);
    if (agent.mcp.some((s) => s.name === TOOLS_SERVER) && agent.tools.length > 0) {
      throw new BindingError(`${HARNESS}: the MCP server name "${TOOLS_SERVER}" is reserved for the agent's own tools`);
    }
    this.#choose(agent.model);
  }

  #choose(prefs: ModelPreferences | undefined) {
    return selectModel(prefs, { ...DEFAULT_MODELS, ...this.#options.models }, { harness: HARNESS, override: this.#options.model, defaultFamily: 'claude-sonnet' });
  }

  async createSession(plan: SessionPlan): Promise<HarnessSession> {
    const choice = this.#choose(plan.model);
    plan.fallback.current = choice.family;
    if (choice.substituted) (this.#options.onNotice ?? console.warn)(`[${HARNESS}] agent ${plan.agent.name}: model preferences replaced by the host's model override`);

    const allowLists = new Map(plan.mcp.map((s) => [s.name, s.tools]));
    const subagents = new Map(plan.subagents.map((s) => [s.name, s]));
    /** What a tool result may carry: the calling session's io.input (a delegate's own, for its tools). */
    const accepts = (owner: string | undefined): IoDirection => ({ ...(owner !== undefined ? subagents.get(owner)!.plan.agent.io.input : plan.agent.io.input), text: true });
    /**
     * Which session a tool call belongs to and how guards name it. A crew delegate's tools
     * are `<delegate>__<tool>` on the in-process server and are gated by the delegate's
     * own guards; an Agent call to a delegate is reported under the delegate's name.
     */
    const describe = (name: string, args: Record<string, unknown>): { info: ToolCallInfo; gate: ToolCallGate; owner?: string; sub?: SubAgentPlan } => {
      const match = /^mcp__(.+?)__(.+)$/.exec(name);
      if (match && match[1] === TOOLS_SERVER) {
        const owned = /^(.+?)__(.+)$/.exec(match[2]!);
        const owner = owned ? subagents.get(owned[1]!) : undefined;
        if (owner) return { info: { harnessName: name, tool: owned![2]!, args }, gate: owner.plan.gate, owner: owner.name };
        return { info: { harnessName: name, tool: match[2]!, args }, gate: plan.gate };
      }
      if (match) return { info: { harnessName: name, tool: match[2]!, mcp: match[1]!, args }, gate: plan.gate };
      const sub = AGENT_TOOLS.includes(name) ? subagents.get(String(args.subagent_type)) : undefined;
      if (sub) return { info: { harnessName: name, tool: sub.name, args }, gate: plan.gate, sub };
      return { info: { harnessName: name, tool: name, args }, gate: plan.gate };
    };
    const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });

    const pre: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const { info, gate, owner, sub } = describe(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      // A delegate's tools are for that delegate only.
      const caller = (input as { agent_type?: string }).agent_type;
      if (owner !== undefined && caller !== owner) return deny(`${info.tool} belongs to ${owner}; only that sub-agent may call it`);
      const allowList = info.mcp !== undefined ? allowLists.get(info.mcp) : undefined;
      const decision =
        allowList && !allowList.includes(info.tool)
          ? { allowed: false, reason: `"${info.tool}" is not in the agent's allow-list for mcp server "${info.mcp}"` }
          : await gate.before(info);
      if (!decision.allowed) return deny(deniedMessage('before_tool_call', decision.reason));
      if (sub) {
        const delegation = await sub.delegation.before(String(info.args.prompt ?? ''));
        if (!delegation.allowed) return deny(delegation.reason ?? 'denied');
      }
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    };
    const post: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PostToolUse') return {};
      const { info, gate, owner, sub } = describe(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      const response = input.tool_response as { content?: unknown; isError?: boolean } | null | undefined;
      let isError = response?.isError === true;
      let text = contentText(response?.content ?? input.tool_response);
      let replaced = false;
      // Images an MCP server returns reach the model only if io.input accepts them.
      let parts: Part[] = responseFiles(responseBlocks(input.tool_response) ?? []);
      const refused = checkParts(accepts(owner), parts, `tool "${info.tool}" result (io.input)`);
      if (refused.length > 0) {
        text = `error: ${new MediaError(refused).message}`;
        isError = replaced = true;
        parts = [];
      }
      if (sub) {
        const after = await sub.delegation.after(String(info.args.prompt ?? ''), text);
        replaced = after.text !== text;
        text = after.text;
        isError = isError || !after.allowed;
      }
      const decision = await gate.after(info, text, isError, parts);
      if (decision.allowed && !replaced) return {};
      const replacement = decision.allowed ? text : deniedMessage('after_tool_call', decision.reason);
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          ...(input.tool_name.startsWith('mcp__') ? { updatedMCPToolOutput: { content: [{ type: 'text', text: replacement }] } } : { updatedToolOutput: replacement }),
        },
      } as never;
    };
    const postFailure: HookCallback = async (input) => {
      if (input.hook_event_name !== 'PostToolUseFailure') return {};
      const { info, gate, sub } = describe(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
      if (sub) await sub.delegation.after(String(info.args.prompt ?? ''), input.error);
      const decision = await gate.after(info, input.error, true);
      if (decision.allowed) return {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PostToolUseFailure',
          additionalContext: deniedMessage('after_tool_call', decision.reason),
        },
      } as never;
    };

    // The delegates' tools share the in-process server, named for their delegate.
    const served = [
      ...plan.tools,
      ...plan.subagents.flatMap((s) => s.plan.tools.map((t) => ({ ...t, name: delegateToolName(s.name, t.name) }))),
    ];
    const agents: Record<string, AgentDefinition> = {};
    for (const sub of plan.subagents) {
      const subChoice = this.#choose(sub.plan.model);
      agents[sub.name] = {
        description: sub.description,
        prompt: sub.plan.prompt,
        tools: sub.plan.tools.map((t) => mcpToolName(TOOLS_SERVER, delegateToolName(sub.name, t.name))),
        model: subChoice.substituted ? 'inherit' : subChoice.model,
      };
    }

    const mcpServers: Record<string, McpServerConfig> = {};
    if (served.length > 0) mcpServers[TOOLS_SERVER] = { type: 'sdk', name: TOOLS_SERVER, instance: toolsServer(served) as never };
    for (const server of plan.mcp) {
      mcpServers[server.name] =
        server.transport === 'stdio'
          ? { type: 'stdio', command: server.command, args: server.args, env: server.env }
          : { type: 'http', url: server.url, headers: server.headers };
    }

    let pluginDir: string | undefined;
    if (plan.skills.length > 0) {
      pluginDir = await mkdtemp(join(tmpdir(), 'crewcompose-claude-plugin-'));
      await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true });
      await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'crewcompose-skills', version: '0.1.0', description: `Skills of agent ${plan.agent.name}` }));
      await materializeSkills(plan.skills, join(pluginDir, 'skills'));
    }

    const inbox = new Inbox();
    const cwd = this.#options.cwd ?? plan.workspace?.cwd;
    const options: Options = {
      systemPrompt: plan.prompt,
      model: choice.model,
      ...(plan.model?.reasoning ? { effort: plan.model.reasoning } : {}),
      tools: [...(this.#options.builtinTools ?? []), ...(plan.subagents.length > 0 ? ['Agent'] : [])],
      ...(plan.subagents.length > 0 ? { agents } : {}),
      mcpServers,
      hooks: { PreToolUse: [{ hooks: [pre] }], PostToolUse: [{ hooks: [post] }], PostToolUseFailure: [{ hooks: [postFailure] }] },
      // Anything a hook did not allow fails closed.
      canUseTool: async (toolName) => ({ behavior: 'deny', message: `${toolName} was not allowed by the agent's guards` }),
      settingSources: [],
      plugins: pluginDir ? [{ type: 'local', path: pluginDir }] : [],
      persistSession: false,
      ...(cwd ? { cwd } : {}),
      ...(this.#options.maxTurns ? { maxTurns: this.#options.maxTurns } : {}),
      ...(this.#options.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: this.#options.pathToClaudeCodeExecutable } : {}),
      ...(this.#options.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: this.#options.spawnClaudeCodeProcess } : {}),
      ...this.#options.sdkOptions,
    };

    const q = query({ prompt: inbox, options });
    const cleanup = async () => {
      inbox.close();
      q.close();
      if (pluginDir) await rm(pluginDir, { recursive: true, force: true });
    };

    try {
      if (plan.mcp.length > 0) await this.#checkMcp(q, plan.mcp.map((s) => ({ name: s.name, tools: s.tools })));
    } catch (error) {
      await cleanup();
      throw error;
    }

    const messages: AsyncIterator<SDKMessage> = q[Symbol.asyncIterator]();
    const turn = async (input: SDKUserMessage['message']['content']) => {
      inbox.push(input);
      while (true) {
        const next = await messages.next();
        if (next.done) throw new Error(`${HARNESS}: Claude Code ended the session before answering`);
        const message = next.value;
        if (message.type !== 'result') continue;
        if (message.subtype === 'success') return { text: message.result, costUsd: message.total_cost_usd };
        throw new Error(`${HARNESS}: ${message.subtype}: ${(message.errors ?? []).join('; ')}`);
      }
    };
    return {
      send: (input: string) => turn(input),
      sendParts: async (parts: Part[]) => turn(userContent(parts) as never),
      close: cleanup,
    };
  }

  async #checkMcp(q: ReturnType<typeof query>, servers: { name: string; tools: string[] | undefined }[]): Promise<void> {
    const deadline = Date.now() + (this.#options.mcpConnectTimeoutMs ?? 30_000);
    while (true) {
      const status = await q.mcpServerStatus();
      const ours = servers.map((s) => ({ server: s, status: status.find((st) => st.name === s.name) }));
      if (ours.some((o) => o.status?.status === 'pending') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        continue;
      }
      for (const { server, status: st } of ours) {
        if (st?.status !== 'connected') throw new BindingError(`mcp server "${server.name}" did not connect (${st?.status ?? 'unknown'}${st?.error ? `: ${st.error}` : ''})`);
        const published = (st.tools ?? []).map((t) => t.name);
        const missing = (server.tools ?? []).filter((t) => !published.includes(t));
        if (missing.length > 0) throw new BindingError(`mcp server "${server.name}" does not publish ${missing.join(', ')}`);
      }
      return;
    }
  }
}

/** Shorthand for `new ClaudeAgentSdkAdapter(options)`. */
export function claudeAgentSdkAdapter(options: ClaudeAgentSdkAdapterOptions = {}): ClaudeAgentSdkAdapter {
  return new ClaudeAgentSdkAdapter(options);
}
