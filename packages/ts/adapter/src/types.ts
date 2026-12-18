import type { Condition, Lock, UiLibraryManifest } from 'crewcompose';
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
  /** `model.fallback`: what to switch to when the model fails during a session (§5.6). */
  fallback?: FallbackRule[];
  /** `model.context`: what happens near the context window (§5.7). */
  context?: ContextPolicy;
}

/** A `type: function` tool, declared in the agent or added by a tool set. */
export interface FunctionToolSpec {
  kind: 'function';
  name: string;
  description: string;
  parameters: JsonSchema;
  /** For an MCP server's tool that a host binds as a function (an eval double): the server's key, so guards can match on `mcp`. */
  mcp?: string;
  /** JSON Pointer of the declaring entry, or the tool set reference that added it. */
  source: string;
  /** The tool is part of a session only when this holds over its params (a tool set's `when:` applies to each of its tools). */
  when?: Condition;
  /** The part that declares it, as `used_by` names it: `tools.<key under tools>` (for a tool set, the `use` entry's key). */
  part: string;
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
  /** Where the server starts: the agent's workspace `cwd`, when it declares a workspace (§6.6). */
  cwd?: string;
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

/** `match:` with every value normalised to a list of globs. `from` and `to` are crew/v1's; `command`, `workflow`, `stage`, `gate` and `trigger` are crew/v2's; `component` is ui@1's; `media` matches file parts' media types. */
export interface Match {
  tool?: string[];
  mcp?: string[];
  skill?: string[];
  memory?: string[];
  knowledge?: string[];
  from?: string[];
  to?: string[];
  command?: string[];
  workflow?: string[];
  stage?: string[];
  gate?: string[];
  trigger?: string[];
  component?: string[];
  /** Media types of the event's file parts (agent/v1 §5.5). */
  media?: string[];
  /** Path globs (workspace rules) over the call's path arguments, relative to the workspace root. */
  path?: string[];
  /** Narrows `path` to arguments read or written. */
  access?: 'read' | 'write';
  /** Host patterns over the hosts of the call's URL arguments. */
  host?: string[];
}

/** A `workspace` block with its defaults applied (agent/v1 §6.6). */
export interface WorkspaceSpec {
  /** Relative to the host-provided root. Present only when the file wrote one. */
  cwd?: string;
  read: string[];
  write: string[];
  deny: string[];
  /** `network.allow`. */
  allow: string[];
  enforce: 'required' | 'best_effort';
}

/** One secret an agent needs (agent/v1 §10.1): whether it may be missing, and the parts that use it. */
export interface SecretNeed {
  optional: boolean;
  users: string[];
  /** The file's own `used_by` list for this secret, present only when it wrote one (agent/v1 §10.1: the least-exposure boundary a registry-published need is checked against). */
  usedBy?: string[];
}

/** One environment value an agent needs (agent/v1 §10.2). */
export interface EnvironmentNeed {
  default?: string;
  users: string[];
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

/** A catalogue string: plain, or by BCP 47 locale (agent/v1 §3.1). */
export type LocalizedString = string | Record<string, string>;

/** An example request a UI can offer as a one-click start (agent/v1 §3.1.2). */
export interface StarterPrompt {
  id?: string;
  label: LocalizedString;
  prompt: LocalizedString;
  params?: Record<string, unknown>;
}

/** `metadata:` as written: catalogue information that never changes what the agent does (agent/v1 §3.1). */
export interface Metadata {
  title?: LocalizedString;
  owner?: { name: string; url?: string; email?: string };
  license?: string;
  tags?: string[];
  /** A `file:` reference (relative to the agent file) or an `https://` URL. */
  icon?: string;
  links?: { homepage?: string; repository?: string; docs?: string; support?: string };
  maturity?: 'experimental' | 'beta' | 'stable' | 'deprecated';
  starter_prompts?: StarterPrompt[];
  default_locale?: string;
}

export interface ExtensionSpec {
  ref: string;
  id: string;
  version: string;
  /** The blocks this extension owns, by key, with the agent's values for those that are present. */
  blocks: Record<string, unknown>;
  events: string[];
}

/** Whose memory a memory is: the identity the runtime binds it to. */
export type MemoryScope = 'user' | 'agent' | 'crew' | 'tenant' | 'session';

/** A `memory:` entry, with defaults applied. */
export interface MemorySpec {
  name: string;
  /** The memory provider the runtime registers under this name. */
  provider: string;
  description?: string;
  scope: MemoryScope;
  read: 'auto' | 'tool';
  write: 'tool' | 'auto' | 'none';
  /** As written, e.g. `180d`. */
  retention?: string;
  /** `retention` in milliseconds. */
  retentionMs?: number;
  /** At most this many memories per recall (default 5). */
  topK: number;
  with: Record<string, unknown>;
}

/** One document of a knowledge part. */
export interface KnowledgeDocument {
  /** POSIX path inside the part. */
  path: string;
  text: string;
}

interface KnowledgeBase {
  name: string;
  description?: string;
  search: 'tool' | 'auto';
  /** At most this many results per search (default 5). */
  topK: number;
}

/** A knowledge source that is a part: its documents are hashed and locked. */
export interface KnowledgePartSpec extends KnowledgeBase {
  kind: 'part';
  ref: string;
  integrity: string;
  documents: KnowledgeDocument[];
}

/** A knowledge source that is a live store, searched through a provider; not locked. */
export interface KnowledgeLiveSpec extends KnowledgeBase {
  kind: 'live';
  provider: string;
  with: Record<string, unknown>;
}

export type KnowledgeSpec = KnowledgePartSpec | KnowledgeLiveSpec;

/** The `session:` block: what the agent asks of session persistence. */
export interface SessionPolicy {
  durable: boolean;
  retention?: string;
}

/** A ui@1 component library, resolved and held to the lock. */
export interface UiLibrarySpec {
  /** The reference as written in `ui.library`. */
  ref: string;
  /** Where it resolved: the exact version for a registry reference (`ui-lib://crewcompose/openui@1.0.0`). */
  url: string;
  integrity: string;
  manifest: UiLibraryManifest;
}

interface OutputBase {
  /** Whether every answer must carry the output; false lets the model answer in plain text. */
  require: boolean;
  /** How often the model is asked again before the turn fails with `output-invalid`. */
  retries: number;
}

/** `output:` with `kind: json`: every answer is a value matching `schema`. */
export interface JsonOutputSpec extends OutputBase {
  kind: 'json';
  schema: JsonSchema;
  /** JSON Pointer to the string field used as the answer's text. */
  text?: string;
}

/** `output:` with `kind: ui`: every answer is a component tree from the ui@1 block's library. */
export interface UiOutputSpec extends OutputBase {
  kind: 'ui';
  library: UiLibrarySpec;
  /** The `ui.components` allow-list (globs), checked on every node. */
  components?: string[];
  fallback: 'text' | 'markdown' | 'omit';
  maxBytes: number;
}

export type OutputSpec = JsonOutputSpec | UiOutputSpec;

/** One modality of `io` after parsing: `true` is `{}`. */
export interface ModalitySpec {
  /** Media type patterns, e.g. `image/png` or `audio/*`; absent means any of the modality. */
  types?: string[];
  maxBytes?: number;
  maxParts?: number;
}

/** One direction of `io`. A modality that is absent is not carried. */
export interface IoDirection {
  text: boolean;
  image?: ModalitySpec;
  audio?: ModalitySpec;
  video?: ModalitySpec;
  file?: ModalitySpec;
}

/** `io:` after parsing, with defaults applied: absent means text in, text out. */
export interface IoSpec {
  input: IoDirection;
  output: IoDirection;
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
  /** The `prompt_ref` the prompt was read from, when the file gives one. */
  promptRef?: string;
  model?: ModelPreferences;
  /** What a session accepts and produces (agent/v1 §5.4). */
  io: IoSpec;
  params: Record<string, JsonSchema>;
  tools: ToolSpec[];
  mcp: McpServerSpec[];
  skills: SkillSpec[];
  hooks: Record<string, HandlerEntry[]>;
  guards: Record<string, HandlerEntry[]>;
  extensions: ExtensionSpec[];
  memory: MemorySpec[];
  knowledge: KnowledgeSpec[];
  session?: SessionPolicy;
  /** The content hash of the agent file (or of the document's canonical JSON), recorded with each stored session. */
  hash?: string;
  /** Every event hooks and guards may use: the core events plus those of declared extensions. */
  events: string[];
  /** Where the agent works and what it may touch, when it declares a workspace. */
  workspace?: WorkspaceSpec;
  /** True when the file declares its secrets; otherwise `secrets` is derived from its placeholders. */
  secretsDeclared: boolean;
  /** Every secret the agent needs, by name. */
  secrets: Record<string, SecretNeed>;
  /** Every environment value the agent needs, by name. */
  environment: Record<string, EnvironmentNeed>;
  /** `limits` (§7.5): bounds on each session. */
  limits?: AgentLimits;
  /** The declared shape of every answer (§5.4), with its schema or component library resolved. */
  output?: OutputSpec;
  /** The lock the references were held to, if there was one. */
  lock?: Lock;
  /** Catalogue metadata, for galleries and A2A cards. A runtime never lets it change behaviour. */
  metadata?: Metadata;
}
