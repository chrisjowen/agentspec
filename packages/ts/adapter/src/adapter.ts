import type { CapabilityMatrix } from './capabilities.ts';
import type { Policy } from './policy.ts';
import type { JsonSchema, McpServerSpec, ModelPreferences, ResolvedAgent, SkillSpec } from './types.ts';

/** What a tool implementation receives besides its arguments. */
export interface ToolContext {
  sessionId: string;
  agent: string;
  params: Record<string, unknown>;
  signal?: AbortSignal | undefined;
}

/** A host implementation of a function tool. Its return value is sent to the model (strings as-is, anything else as JSON). */
export type ToolImplementation = (args: Record<string, unknown>, context: ToolContext) => unknown;

/** A tool ready for a harness: its declaration plus a bound implementation. Guards are not applied here; the adapter applies them where its harness intercepts tool calls. */
export interface BoundTool {
  name: string;
  description: string;
  parameters: JsonSchema;
  kind: 'function' | 'agent';
  invoke(args: Record<string, unknown>, signal?: AbortSignal): Promise<string>;
}

/**
 * How a harness reports a tool call to the session policy. Adapters call these from
 * the harness's own interception point (middleware, hook, extension event) so guards
 * and hooks cover every tool the model calls, including harness built-ins.
 */
export interface ToolCallGate {
  /** `before_tool_call`: returns the decision; on deny the call must not run and the model is told why. */
  before(call: ToolCallInfo): Promise<{ allowed: boolean; reason?: string }>;
  /** `after_tool_call`: returns the decision; on deny the result is withheld from the model. */
  after(call: ToolCallInfo, result: string, isError: boolean): Promise<{ allowed: boolean; reason?: string }>;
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
}

/** What a harness returns for one user turn. */
export interface HarnessTurn {
  text: string;
}

/** One running harness session. */
export interface HarnessSession {
  send(input: string): Promise<HarnessTurn>;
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
  /**
   * Check the agent before any session starts: throw UnsupportedFeatureError for parts the
   * harness cannot carry, or BindingError when it cannot pick a model.
   */
  prepare(agent: ResolvedAgent): void | Promise<void>;
  /** Map a session plan onto the harness. */
  createSession(plan: SessionPlan): Promise<HarnessSession>;
}
