import type { Condition, Lock } from 'agentspec';
import type { ContextPolicy } from './context.ts';
import type { FallbackRule } from './fallback.ts';
import type { AgentLimits } from './limits.ts';

/** A JSON Schema object (draft 2020-12). */
export type JsonSchema = Record<string, unknown>;

export type Reasoning = 'low' | 'medium' | 'high' | 'xhigh';

/** `model:` after parsing: preferences only, never a provider. */
export interface ModelPreferences {
  /** Model families in order of preference, e.g. `claude-opus`. */
  prefer: string[];
  reasoning?: Reasoning;
  /** Smallest acceptable context window, in tokens. */
  minContext?: number;
  /** `model.fallback`: what to switch to when the model fails during a session (§5.4). */
  fallback?: FallbackRule[];
  /** `model.context`: what happens near the context window (§5.5). */
  context?: ContextPolicy;
}

/** A `type: function` tool, declared in the agent or added by a tool set. */
export interface FunctionToolSpec {
  kind: 'function';
  name: string;
  description: string;
  parameters: JsonSchema;
  /** JSON Pointer of the declaring entry, or the tool set reference that added it. */
  source: string;
  /** The tool is part of a session only when this holds over its params (a tool set's `when:` applies to each of its tools). */
  when?: Condition;
}

/** A `type: agent` tool: a complete, independent sub-agent the model calls as a tool. */
export interface AgentToolSpec {
  kind: 'agent';
  name: string;
  description: string;
  agent: ResolvedAgent;
  source: string;
  when?: Condition;
}

/** How to reach an agent someone else runs. Strings may still hold `${secret:NAME}` placeholders until a session fills them. */
export interface RemoteSpec {
  protocol: 'a2a' | 'mcp' | 'http';
  /** a2a: the agent card's URL. */
  card?: string;
  /** mcp: the Streamable HTTP endpoint; http: the endpoint. */
  url?: string;
  /** mcp: the server's tool that runs the agent. */
  tool?: string;
  /** Sent as `Authorization: Bearer <bearer>`. */
  bearer?: string;
  headers: Record<string, string>;
  /** Per-call timeout in milliseconds. */
  timeoutMs?: number;
}

/** A `type: agent` tool with `remote:`: an agent someone else runs, called as a tool. */
export interface RemoteAgentToolSpec {
  kind: 'remote';
  name: string;
  description: string;
  remote: RemoteSpec;
  source: string;
  when?: Condition;
}

export type ToolSpec = FunctionToolSpec | AgentToolSpec | RemoteAgentToolSpec;

interface McpServerBase {
  /** The server's key under `mcp`. */
  name: string;
  /** The allow-list, when the agent gives one. */
  tools?: string[];
  /** The `mcp://` reference it came from, for registered servers. */
  ref?: string;
  /** The server is part of a session only when this holds over its params. */
  when?: Condition;
}

export interface RemoteMcpServer extends McpServerBase {
  transport: 'http';
  url: string;
  headers: Record<string, string>;
}

export interface LocalMcpServer extends McpServerBase {
  transport: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** An MCP server entry. Strings may still hold `${secret:NAME}` placeholders until a session fills them. */
export type McpServerSpec = RemoteMcpServer | LocalMcpServer;

/** A skill part, resolved to its files. */
export interface SkillSpec {
  /** From the SKILL.md front matter, else the reference's name. */
  name: string;
  description?: string;
  ref: string;
  integrity: string;
  /** POSIX relative path → bytes. A single-file skill is stored as `SKILL.md`. */
  files: ReadonlyMap<string, Uint8Array>;
  /** The skill is part of a session only when this holds over its params. */
  when?: Condition;
}

/** `match:` with every value normalised to a list of globs. `from` and `to` are crew/v1's; `command`, `workflow`, `stage`, `gate` and `trigger` are crew/v2's. */
export interface Match {
  tool?: string[];
  mcp?: string[];
  skill?: string[];
  from?: string[];
  to?: string[];
  command?: string[];
  workflow?: string[];
  stage?: string[];
  gate?: string[];
  trigger?: string[];
}

/** A hook or guard entry, with guard sets already expanded in place. */
export interface HandlerEntry {
  handler: string;
  with: Record<string, unknown>;
  match?: Match;
  /** JSON Pointer of the entry, or the guard set reference it came from. */
  source: string;
  /** A guard is part of a session only when this holds over its params (a guard set's `when:` applies to each of its entries). */
  when?: Condition;
  /** Marks a guard that `when:` may remove. */
  optional?: boolean;
}

export interface ExtensionSpec {
  ref: string;
  id: string;
  version: string;
  /** The blocks this extension owns, by key, with the agent's values for those that are present. */
  blocks: Record<string, unknown>;
  events: string[];
}

/**
 * An agent/v1 file after validation and resolution: every reference has been read and held to
 * the lock. It still holds `{{params...}}` templates and every `when:` entry; a session's view of
 * it, with templates filled and filtered entries gone, comes from `agentForSession`.
 */
export interface ResolvedAgent {
  /** The agent file, when it came from disk. */
  path?: string;
  name: string;
  version?: string;
  description?: string;
  prompt: string;
  model?: ModelPreferences;
  params: Record<string, JsonSchema>;
  tools: ToolSpec[];
  mcp: McpServerSpec[];
  skills: SkillSpec[];
  hooks: Record<string, HandlerEntry[]>;
  guards: Record<string, HandlerEntry[]>;
  extensions: ExtensionSpec[];
  /** Every event hooks and guards may use: the core events plus those of declared extensions. */
  events: string[];
  /** `limits` (§7.5): bounds on each session. */
  limits?: AgentLimits;
  /** The lock the references were held to, if there was one. */
  lock?: Lock;
}
