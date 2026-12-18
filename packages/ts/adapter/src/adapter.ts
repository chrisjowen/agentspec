import type { CapabilityMatrix } from './capabilities.ts';
import type { ContextManager } from './context.ts';
import type { ModelFallback } from './fallback.ts';
import type { ReportedUsage, SessionMeter } from './limits.ts';
import type { Part } from './media.ts';
import type { CrewCapabilities } from './crew/types.ts';
import type { OutputPlan } from './output.ts';
import type { Policy } from './policy.ts';
import type { HistoryTurn } from './sessions/recorder.ts';
import type { JsonSchema, McpServerSpec, ModelPreferences, ResolvedAgent, SkillSpec } from './types.ts';
import type { ToolArguments } from './workspace.ts';

/** What a tool implementation receives besides its arguments. */
export interface ToolContext {
  sessionId: string;
  agent: string;
  params: Record<string, unknown>;
  signal?: AbortSignal | undefined;
  /** The secrets this tool uses (by `used_by`, or its binding's published secrets), and nothing else (agent/v1 §10.3). */
  secrets?: Readonly<Record<string, string>>;
  /** The declared environment values this tool uses. */
  environment?: Readonly<Record<string, string>>;
}

/**
 * A host implementation of a function tool. Its return value is sent to the model: strings
 * as-is, an array of message parts (text and files) as parts, anything else as JSON.
 */
export type ToolImplementation = (args: Record<string, unknown>, context: ToolContext) => unknown;

/** A tool ready for a harness: its declaration plus a bound implementation. Guards are not applied here; the adapter applies them where its harness intercepts tool calls. */
export interface BoundTool {
  name: string;
  description: string;
  parameters: JsonSchema;
  /** `agent` for sub-agents, remote agents and a crew lead's delegates. */
  kind: 'function' | 'agent';
  /** For an MCP server's tool bound as a function (an eval double): the server's key, which the gate reports as the call's `mcp`. */
  mcp?: string;
  /** The result as text. Throws `MediaError` if the result has file parts: a harness that carries media calls `invokeParts`. */
  invoke(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
  /** The result as message parts, every file part already checked against the agent's `io.input`. */
  invokeParts(args: Record<string, unknown>, signal?: AbortSignal): Promise<Part[]>;
}

/**
 * A crew delegation the harness runs with its own sub-agent feature. The adapter reports
 * each delegation here, from the same interception point it gates tool calls at, so the
 * crew's message guards and the delegate's own turn events still run.
 */
export interface DelegationGate {
  /** Before the sub-agent runs. On deny it must not run and the lead is told why. */
  before(task: string): Promise<{ allowed: boolean; reason?: string }>;
  /** After it answered. `text` is what the lead must be shown: the answer, or why it was withheld. */
  after(task: string, result: string): Promise<{ allowed: boolean; reason?: string; text: string }>;
}

/** A crew delegate the lead's harness runs as a native sub-agent. */
export interface SubAgentPlan {
  /** The member's name: the sub-agent's name in the harness and the tool name the lead's guards match. */
  name: string;
  description: string;
  /** The delegate's own plan: its prompt, model, tools (bound, gated by its own guards) and skills. */
  plan: SessionPlan;
  delegation: DelegationGate;
}

/**
 * How a harness reports a tool call to the session policy. Adapters call these from
 * the harness's own interception point (middleware, hook, extension event) so guards
 * and hooks cover every tool the model calls, including harness built-ins.
 */
export interface ToolCallGate {
  /** `before_tool_call`: returns the decision; on deny the call must not run and the model is told why. */
  before(call: ToolCallInfo): Promise<{ allowed: boolean; reason?: string }>;
  /** `after_tool_call`: returns the decision; on deny the result is withheld from the model. `parts` are the result's message parts, when it has files. */
  after(call: ToolCallInfo, result: string, isError: boolean, parts?: Part[]): Promise<{ allowed: boolean; reason?: string }>;
}

export interface ToolCallInfo {
  /** The harness's name for the tool, e.g. `mcp__github__search_issues`. */
  harnessName: string;
  /** The name agent/v1 matches against: the agent's tool name, or the name an MCP server publishes. */
  tool: string;
  /** The MCP server key, for MCP tools. */
  mcp?: string;
  args: Record<string, unknown>;
}

/** Everything an adapter needs to start one harness session, with all host bindings applied. */
export interface SessionPlan {
  agent: ResolvedAgent;
  sessionId: string;
  /** The system prompt after extension appliers and prompt rendering. */
  prompt: string;
  model: ModelPreferences | undefined;
  /** Validated params with defaults applied. */
  params: Record<string, unknown>;
  /** Function, tool-set and agent tools, bound to implementations. */
  tools: BoundTool[];
  /** MCP servers with `${secret:NAME}` placeholders filled. */
  mcp: McpServerSpec[];
  skills: SkillSpec[];
  /** Report tool calls to the agent's guards and hooks. */
  gate: ToolCallGate;
  policy: Policy;
  /** The session's workspace, absolute, when a boundary applies: the harness's working directory is `cwd`. */
  workspace?: { root: string; cwd: string };
  /**
   * Crew delegates to run as native sub-agents. Empty unless the adapter declares
   * `crew.native_subagents` and a crew's pattern asked for them.
   */
  subagents: SubAgentPlan[];
  /**
   * A resumed session's earlier exchanges, oldest first, to seed the harness conversation
   * with. Empty unless the adapter declares `sessions.resume` native; otherwise the core
   * puts them in the prompt instead.
   */
  history: HistoryTurn[];
  /**
   * The session's limits (§7.5). Adapters that emulate `limits.steps` call `step()` before
   * every model call; those that emulate `limits.tokens` report each call's `usage()`.
   * The core counts turns, tool calls (through `gate`), wall-clock time and turn costs itself.
   */
  limits: SessionMeter;
  /**
   * The session's model fallback (§5.6), for adapters that declare `model.fallback`: set
   * `current` to the family chosen at start, report each failed model call to `failed()`
   * (with the error mapped to a {@link ModelError} class) and act on its decision.
   */
  fallback: ModelFallback;
  /** The context policy (§5.7), for adapters that declare `model.context`; undefined when the agent has none. */
  context: ContextManager | undefined;
  /**
   * The agent's declared output (§5.4), when it has one. With `emulated` the runtime has
   * already added the `respond` tool and its instructions; a native adapter has its harness
   * produce a value matching `schema` and returns it as {@link HarnessTurn.output}.
   */
  output?: OutputPlan;
}

/** The tokens a turn used, as the harness reports them. */
export interface TokenUsage {
  /** The model that answered, as the provider names it, e.g. `claude-opus-4-1`. */
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
}

/** What a harness returns for one user turn. */
export interface HarnessTurn {
  text: string;
  /** The response as message parts, when it has files (agent/v1 §5.5); `text` is then its text parts joined. */
  parts?: Part[];
  /** What the turn cost, for adapters that declare `crew.cost_reporting`. */
  costUsd?: number;
  /** The model and tokens the turn used, when the harness reports them. Telemetry and run tracking read it. */
  usage?: TokenUsage;
  /**
   * The answer's structured value, from a harness with native structured output (`output.json`
   * or `output.ui` declared `native`). The runtime validates it; an adapter never repairs it.
   */
  output?: unknown;
}

/** One running harness session. */
export interface HarnessSession {
  /** Run one user turn. `signal` aborts when a wall-clock limit ends the turn: stop the loop and in-flight calls. */
  send(input: string, options?: { signal?: AbortSignal }): Promise<HarnessTurn>;
  /** A turn with file parts, in order. Required of a harness that declares any `io.input` flag. `signal` as for `send`. */
  sendParts?(input: Part[], options?: { signal?: AbortSignal }): Promise<HarnessTurn>;
  close(): Promise<void>;
}

/**
 * The strategy interface: one implementation per harness. The shared runtime
 * (`createAgent`) loads, validates and resolves the agent, binds tools,
 * handlers, secrets and params, runs the session- and turn-level events, and asks
 * the adapter only to map the plan onto its harness.
 */
export interface HarnessAdapter {
  /** Stable harness id, e.g. `deepagents`. */
  readonly id: string;
  /** What this harness carries natively, emulates or cannot carry. */
  readonly capabilities: CapabilityMatrix;
  /** What this harness can do for a crew (crew/v1): native sub-agents, parallel sessions and so on. */
  readonly crew: CrewCapabilities;
  /**
   * The path and URL arguments of the harness's built-in tools, by harness tool name, for the
   * emulated workspace guard (agent/v1 §6.6). A built-in marked `unbounded` (a shell) is denied
   * while a required workspace applies.
   */
  readonly toolArguments?: Record<string, ToolArguments>;
  /**
   * Check the agent before any session starts: throw UnsupportedFeatureError for parts the
   * harness cannot carry, or BindingError when it cannot pick a model.
   */
  prepare(agent: ResolvedAgent): void | Promise<void>;
  /** Map a session plan onto the harness. */
  createSession(plan: SessionPlan): Promise<HarnessSession>;
}
