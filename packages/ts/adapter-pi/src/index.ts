import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSupported,
  BindingError,
  checkParts,
  deniedMessage,
  materializeSkills,
  selectModel,
  stdioEnvironment,
  type CapabilityMatrix,
  type CrewCapabilities,
  type HarnessAdapter,
  type HarnessSession,
  type FilePart,
  type McpServerSpec,
  MediaError,
  type ModelOption,
  type ModelPreferences,
  type Part,
  type Reasoning,
  type ResolvedAgent,
  type SessionPlan,
  type ToolArguments,
  type ToolCallInfo,
} from '@crewcompose/adapter';
import type { ImageContent, Model, TextContent } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  loadSkillsFromDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { McpClient, StdioTransport, StreamableHttpTransport, toLlmContent } from '@earendil-works/pi-mcp';

export const HARNESS = 'pi';

/** A Pi model by provider and id, as `ModelRuntime.getModel` takes them. */
export interface PiModelRef {
  provider: string;
  id: string;
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface PiAdapterOptions {
  /** Model families the host can serve, merged over {@link DEFAULT_MODELS}. */
  models?: Record<string, ModelOption<PiModelRef>>;
  /** Force a Pi model (for example the faux provider's in tests). Recorded as a substitution. */
  model?: Model<any>;
  /** Pi's model and auth runtime. Defaults to `ModelRuntime.create()` (Pi's own auth.json and models.json). */
  modelRuntime?: ModelRuntime | (() => Promise<ModelRuntime>);
  /** Working directory for Pi's built-in tools. Default: process.cwd(). */
  cwd?: string;
  /**
   * Pi built-in tools to enable alongside the agent's own (read, bash, edit, write, ...).
   * Default: none, except `read` when the agent has skills, which Pi needs to open SKILL.md.
   */
  builtinTools?: string[];
  /**
   * Whether Pi resizes and re-encodes a turn's images before the model sees them (Pi's
   * `images.autoResize`, default true). Pi leaves out, with a note to the model, an image it
   * cannot process.
   */
  autoResizeImages?: boolean;
  /** Operator-visible notices, such as a model substitution. Defaults to console.warn. */
  onNotice?: (message: string) => void;
}

/** Families served out of the box. Hosts override these with `models`. */
export const DEFAULT_MODELS: Record<string, ModelOption<PiModelRef>> = {
  'claude-opus': { model: { provider: 'anthropic', id: 'claude-opus-5-5' }, contextWindow: 200_000 },
  'claude-sonnet': { model: { provider: 'anthropic', id: 'claude-sonnet-5' }, contextWindow: 200_000 },
  'claude-haiku': { model: { provider: 'anthropic', id: 'claude-haiku-4-5' }, contextWindow: 200_000 },
  'gpt-5': { model: { provider: 'openai', id: 'gpt-5' }, contextWindow: 400_000 },
};

/** agent/v1 reasoning levels are Pi thinking levels of the same name. */
export function thinkingLevel(reasoning: Reasoning | undefined): ThinkingLevel | undefined {
  return reasoning;
}

export const capabilities: CapabilityMatrix = {
  prompt: { support: 'native', note: "Replaces Pi's system prompt through the resource loader." },
  'model.prefer': { support: 'native', note: 'First family in the model table found in the Pi `ModelRuntime`.' },
  'model.reasoning': { support: 'native', note: 'Passed as Pi `thinkingLevel`; Pi clamps it to what the model supports.' },
  'model.min_context': { support: 'native', note: 'Families whose table entry has a smaller context window are skipped.' },
  'model.fallback': { support: 'unsupported', note: "Not mapped yet: Pi's own retries are turned off and failed calls are not reported to the runtime, so a declared fallback is refused." },
  'model.context': { support: 'unsupported', note: "Not mapped yet: Pi's compaction is turned off, so a declared context policy is refused rather than ignored." },
  params: { support: 'emulated', note: 'Validated by the core; reach tools and handlers through their context.' },
  'tools.function': { support: 'native', note: 'Registered as Pi custom tools with the JSON Schema as parameters.' },
  'tools.toolset': { support: 'native', note: 'Expanded by the core into function tools.' },
  'tools.agent': { support: 'emulated', note: 'A custom tool that runs the sub-agent in its own Pi session (Pi has no built-in sub-agents).' },
  'tools.remote': { support: 'emulated', note: 'A custom tool the core binds to the remote agent (A2A, MCP or HTTP).' },
  'mcp.local': { support: 'native', note: 'Connected with `@earendil-works/pi-mcp` (stdio); tools are named `mcp__<server>__<tool>`.' },
  'mcp.remote': { support: 'native', note: 'Connected with `@earendil-works/pi-mcp` (Streamable HTTP).' },
  'mcp.registered': { support: 'native', note: 'Resolved by the core to a local or remote server.' },
  'mcp.tool_allowlist': { support: 'native', note: 'Only listed tools are registered; a listed tool the server lacks fails the session.' },
  skills: { support: 'native', note: 'Written to a directory and loaded with `loadSkillsFromDir`; Pi lists them in the prompt and the model reads them with `read`.' },
  'events.session': { support: 'emulated', note: 'Run by the core around the Pi session.' },
  'events.turn': { support: 'emulated', note: 'Run by the core around each `session.prompt`.' },
  'events.tool': { support: 'native', note: 'An inline extension gates `tool_call` (block) and `tool_result` (replace) for every tool.' },
  'events.response': { support: 'emulated', note: 'Run by the core on the last assistant text before it is returned.' },
  'events.extension': { support: 'emulated', note: 'Fired by the host with `session.dispatch`.' },
  'guards.ask': { support: 'emulated', note: 'Resolved by the host approver inside the `tool_call` handler.' },
  'limits.steps': { support: 'unsupported', note: "Not mapped yet: Pi's model calls are not reported to the runtime, so a declared `max_steps` is refused." },
  'limits.tokens': { support: 'unsupported', note: "Not mapped yet: token usage is not reported per call, so declared token limits are refused." },
  extensions: { support: 'emulated', note: 'Applied by the core (prompt appliers).' },
  memory: { support: 'emulated', note: 'Recall and remember tools and automatic recall into the turn input, run by the core.' },
  knowledge: { support: 'emulated', note: 'Search tools and automatic recall into the turn input, run by the core.' },
  'sessions.resume': { support: 'emulated', note: 'The core puts the stored turns in the system prompt.' },
  'workspace.fs': { support: 'emulated', note: "The core's workspace guard checks every tool call's path arguments in the `tool_call` handler, Pi's file tools included; `bash` is denied while a required workspace applies." },
  'workspace.network': { support: 'emulated', note: "The core's workspace guard checks every tool call's URL arguments in the `tool_call` handler." },
  'output.json': { support: 'emulated', note: 'The core adds a `respond` tool whose parameters are the schema, then validates the value and retries.' },
  'output.ui': { support: 'emulated', note: 'The core adds a `respond` tool for the ui@1 library\'s tree; the tree reaches the host unchanged.' },
  'io.input.image': { support: 'native', note: 'Passed as Pi `images` on the prompt (after its text) and as `image` content in tool results.' },
  'io.input.audio': { support: 'unsupported', note: 'Pi messages carry text and images only.' },
  'io.input.video': { support: 'unsupported', note: 'Pi messages carry text and images only.' },
  'io.input.file': { support: 'unsupported', note: 'Pi messages carry text and images only.' },
  'io.output.image': { support: 'unsupported', note: 'Pi assistant messages carry text only.' },
  'io.output.audio': { support: 'unsupported', note: 'Pi assistant messages carry text only.' },
  'io.output.video': { support: 'unsupported', note: 'Pi assistant messages carry text only.' },
  'io.output.file': { support: 'unsupported', note: 'Pi assistant messages carry text only.' },
};

/** The path arguments of Pi's built-in tools, for the workspace guard. `bash` cannot be checked. */
export const builtinToolArguments: Record<string, ToolArguments> = {
  read: { paths: { path: 'read' } },
  write: { paths: { path: 'write' } },
  edit: { paths: { path: 'write' } },
  ls: { paths: { path: 'read' } },
  grep: { paths: { path: 'read' } },
  find: { paths: { path: 'read' } },
  bash: { unbounded: true },
};

/**
 * What Pi does for a crew. Pi has no sub-agents, so an orchestrator's delegates are
 * coordinated: each one a custom tool of the lead. Each turn reports its cost from
 * Pi's session stats.
 */
export const crewCapabilities: CrewCapabilities = {
  native_subagents: false,
  parallel_sessions: true,
  structured_output: true,
  streaming: false,
  cost_reporting: true,
  delegate_usage_reporting: false,
};

/** The harness name agent/v1 MCP tools get: `mcp__<server>__<tool>`. */
export function mcpToolName(server: string, toolName: string): string {
  return `mcp__${server}__${toolName}`;
}

/** Text of Pi content: its text blocks. Images travel as parts. */
const textOf = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap((block) => (block.type === 'text' ? [block.text ?? ''] : [])).join('\n');

/** The images in Pi content, as file parts. */
function imageParts(content: readonly { type: string; data?: string; mimeType?: string }[]): FilePart[] {
  return content.flatMap((block) =>
    block.type === 'image' && typeof block.data === 'string' ? [{ type: 'file' as const, media_type: block.mimeType ?? 'image/png', data: new Uint8Array(Buffer.from(block.data, 'base64')) }] : [],
  );
}

/** Pi image content for a file part; Pi carries no other files. */
function imageContent(part: FilePart, where: string): ImageContent {
  if (!part.media_type.startsWith('image/')) throw new MediaError([`${where}: ${part.media_type}: pi carries only images`]);
  return { type: 'image', data: Buffer.from(part.data ?? new Uint8Array()).toString('base64'), mimeType: part.media_type };
}

/** A tool result's parts as Pi tool result content: text and images, in order. */
function toolContent(tool: string, parts: readonly Part[]): (TextContent | ImageContent)[] {
  return parts.map((part) => (part.type === 'text' ? { type: 'text' as const, text: part.text } : imageContent(part, `tool "${tool}" result`)));
}

async function connectMcp(server: McpServerSpec): Promise<McpClient> {
  const client = new McpClient({ name: 'crewcompose', version: '0.1.0' });
  const transport =
    server.transport === 'stdio'
      ? new StdioTransport({ command: server.command, args: server.args, env: stdioEnvironment(server.env), inheritEnv: false, ...(server.cwd ? { cwd: server.cwd } : {}) })
      : new StreamableHttpTransport({ url: server.url, headers: server.headers });
  await client.connect(transport);
  return client;
}

/** The Pi coding agent (earendil-works pi-coding-agent SDK) strategy. */
export class PiAdapter implements HarnessAdapter {
  readonly id = HARNESS;
  readonly capabilities = capabilities;
  readonly crew = crewCapabilities;
  readonly toolArguments = builtinToolArguments;
  readonly #options: PiAdapterOptions;
  #runtime: Promise<ModelRuntime> | undefined;

  constructor(options: PiAdapterOptions = {}) {
    this.#options = options;
  }

  prepare(agent: ResolvedAgent): void {
    assertSupported(HARNESS, agent, capabilities);
    this.#choose(agent.model);
  }

  #choose(prefs: ModelPreferences | undefined) {
    return selectModel<PiModelRef | Model<any>>(prefs, { ...DEFAULT_MODELS, ...this.#options.models }, {
      harness: HARNESS,
      override: this.#options.model,
      defaultFamily: 'claude-sonnet',
    });
  }

  #modelRuntime(): Promise<ModelRuntime> {
    const configured = this.#options.modelRuntime;
    this.#runtime ??= typeof configured === 'function' ? configured() : configured ? Promise.resolve(configured) : ModelRuntime.create();
    return this.#runtime;
  }

  async createSession(plan: SessionPlan): Promise<HarnessSession> {
    const choice = this.#choose(plan.model);
    plan.fallback.current = choice.family;
    if (choice.substituted) (this.#options.onNotice ?? console.warn)(`[${HARNESS}] agent ${plan.agent.name}: model preferences replaced by the host's model override`);
    const modelRuntime = await this.#modelRuntime();
    let model: Model<any>;
    if (choice.substituted) model = choice.model as Model<any>;
    else {
      const ref = choice.model as PiModelRef;
      const found = modelRuntime.getModel(ref.provider, ref.id);
      if (!found) throw new BindingError(`${HARNESS}: model ${ref.provider}/${ref.id} (for ${choice.family}) is not in the Pi model runtime`);
      model = found;
    }

    const names = new Map<string, ToolCallInfo>();
    const customTools: ToolDefinition[] = plan.tools.map((bound) => {
      names.set(bound.name, { harnessName: bound.name, tool: bound.name, args: {} });
      return {
        name: bound.name,
        label: bound.name,
        description: bound.description,
        parameters: bound.parameters as never,
        execute: async (_id: string, params: unknown, signal: AbortSignal | undefined) => ({
          content: toolContent(bound.name, await bound.invokeParts(params as Record<string, unknown>, signal)),
          details: undefined,
        }),
      } as unknown as ToolDefinition;
    });

    const clients: McpClient[] = [];
    const temp: string[] = [];
    const cleanup = async () => {
      await Promise.allSettled(clients.map((c) => c.close()));
      await Promise.allSettled(temp.map((dir) => rm(dir, { recursive: true, force: true })));
    };

    try {
      for (const server of plan.mcp) {
        const client = await connectMcp(server);
        clients.push(client);
        const published = await client.listTools();
        const missing = (server.tools ?? []).filter((t) => !published.some((p) => p.name === t));
        if (missing.length > 0) throw new BindingError(`mcp server "${server.name}" does not publish ${missing.join(', ')}`);
        for (const t of published) {
          if (server.tools && !server.tools.includes(t.name)) continue;
          const harnessName = mcpToolName(server.name, t.name);
          names.set(harnessName, { harnessName, tool: t.name, mcp: server.name, args: {} });
          customTools.push({
            name: harnessName,
            label: t.title ?? t.name,
            description: t.description ?? t.name,
            parameters: { ...t.inputSchema, type: 'object', properties: t.inputSchema.properties ?? {} } as never,
            execute: async (_id: string, params: unknown, signal: AbortSignal | undefined) => {
              const result = await client.callTool(t.name, params as Record<string, unknown>, signal ? { signal } : {});
              return { content: toLlmContent(result), details: undefined, isError: result.isError === true };
            },
          } as unknown as ToolDefinition);
        }
      }

      const agentDir = await mkdtemp(join(tmpdir(), 'crewcompose-pi-agent-'));
      temp.push(agentDir);
      let skillsDir: string | undefined;
      if (plan.skills.length > 0) {
        skillsDir = await mkdtemp(join(tmpdir(), 'crewcompose-skills-'));
        temp.push(skillsDir);
        await materializeSkills(plan.skills, skillsDir);
      }

      const guards: ExtensionFactory = (pi) => {
        pi.on('tool_call', async (event) => {
          const info: ToolCallInfo = { ...(names.get(event.toolName) ?? { harnessName: event.toolName, tool: event.toolName }), args: event.input };
          const decision = await plan.gate.before(info);
          return decision.allowed ? undefined : { block: true, reason: deniedMessage('before_tool_call', decision.reason) };
        });
        pi.on('tool_result', async (event) => {
          const info: ToolCallInfo = { ...(names.get(event.toolName) ?? { harnessName: event.toolName, tool: event.toolName }), args: event.input };
          // Images from any tool (MCP, built-ins) reach the model only if io.input accepts them.
          const parts = imageParts(event.content);
          const refused = checkParts({ ...plan.agent.io.input, text: true }, parts, `tool "${info.tool}" result (io.input)`);
          if (refused.length > 0) {
            const text = `error: ${new MediaError(refused).message}`;
            const decision = await plan.gate.after(info, text, true);
            return { content: [{ type: 'text', text: decision.allowed ? text : deniedMessage('after_tool_call', decision.reason) }], isError: true };
          }
          const decision = await plan.gate.after(info, textOf(event.content), event.isError, parts);
          return decision.allowed ? undefined : { content: [{ type: 'text', text: deniedMessage('after_tool_call', decision.reason) }], isError: true };
        });
      };

      const cwd = this.#options.cwd ?? plan.workspace?.cwd ?? process.cwd();
      const dir = skillsDir;
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir,
        systemPrompt: plan.prompt,
        appendSystemPrompt: [],
        extensionFactories: [{ name: 'crewcompose-guards', factory: guards }],
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
        skillsOverride: () => (dir ? loadSkillsFromDir({ dir, source: 'crewcompose' }) : { skills: [], diagnostics: [] }),
      });
      await resourceLoader.reload();

      const builtins = this.#options.builtinTools ?? (plan.skills.length > 0 ? ['read'] : []);
      const level = thinkingLevel(plan.model?.reasoning);
      const { session } = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        model,
        ...(level ? { thinkingLevel: level } : {}),
        tools: [...builtins, ...customTools.map((t) => t.name)],
        customTools,
        resourceLoader,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, images: { autoResize: this.#options.autoResizeImages ?? true } } as never),
      });
      await session.bindExtensions({});

      /** One turn. Pi puts a prompt's images after its text. */
      const turn = async (input: string, images?: ImageContent[]) => {
        const spent = session.getSessionStats().cost;
        await session.prompt(input, images ? { images } : undefined);
        return { text: session.getLastAssistantText() ?? '', costUsd: session.getSessionStats().cost - spent };
      };
      return {
        send: (input: string) => turn(input),
        sendParts: async (parts: Part[]) =>
          turn(
            textOf(parts.flatMap((p) => (p.type === 'text' ? [p] : []))),
            parts.flatMap((p) => (p.type === 'file' ? [imageContent(p, 'turn input')] : [])),
          ),
        async close() {
          session.dispose();
          await cleanup();
        },
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}

/** Shorthand for `new PiAdapter(options)`. */
export function piAdapter(options: PiAdapterOptions = {}): PiAdapter {
  return new PiAdapter(options);
}
