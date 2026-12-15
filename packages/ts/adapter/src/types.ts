import type { Lock } from 'agentspec';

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
}

/** A `type: function` tool, declared in the agent or added by a tool set. */
export interface FunctionToolSpec {
  kind: 'function';
  name: string;
  description: string;
  parameters: JsonSchema;
  /** JSON Pointer of the declaring entry, or the tool set reference that added it. */
  source: string;
}

/** A `type: agent` tool: a complete, independent sub-agent the model calls as a tool. */
export interface AgentToolSpec {
  kind: 'agent';
  name: string;
  description: string;
  agent: ResolvedAgent;
  source: string;
}

export type ToolSpec = FunctionToolSpec | AgentToolSpec;

interface McpServerBase {
  /** The server's key under `mcp`. */
  name: string;
  /** The allow-list, when the agent gives one. */
  tools?: string[];
  /** The `mcp://` reference it came from, for registered servers. */
  ref?: string;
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
}

/** `match:` with every value normalised to a list of globs. */
export interface Match {
  tool?: string[];
  mcp?: string[];
  skill?: string[];
}

/** A hook or guard entry, with guard sets already expanded in place. */
export interface HandlerEntry {
  handler: string;
  with: Record<string, unknown>;
  match?: Match;
  /** JSON Pointer of the entry, or the guard set reference it came from. */
  source: string;
}

export interface ExtensionSpec {
  ref: string;
  id: string;
  version: string;
  /** The blocks this extension owns, by key, with the agent's values for those that are present. */
  blocks: Record<string, unknown>;
  events: string[];
}

/** An agent/v1 file after validation and resolution: every reference has been read and held to the lock. */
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
  /** The lock the references were held to, if there was one. */
  lock?: Lock;
}
