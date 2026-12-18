import type { Lock, RegistryResolver } from 'crewcompose';
import type { BoundTool, HarnessAdapter, SubAgentPlan, ToolImplementation } from './adapter.ts';
import type { Summarizer } from './context.ts';
import type { ExtensionApplier } from './extensions.ts';
import type { HandlerRegistry, SessionParent } from './handlers.ts';
import type { Instrumentation } from './instrumentation.ts';
import type { LimitCap } from './limits.ts';
import type { MediaFetcher } from './media.ts';
import type { Identity, KnowledgeIndexer } from './memory/types.ts';
import type { Approver, HookFailure, PolicyObserver } from './policy.ts';
import type { EnvironmentResolver, SecretResolver } from './preflight.ts';
import type { RemoteOptions } from './remote.ts';
import type { TurnRecord, SessionStore } from './sessions/types.ts';
import type { WorkspaceSpec } from './types.ts';

/** How an agent is bound to a harness: everything `createAgent` takes besides the agent itself. */
export interface AgentOptions {
  /** The harness to run on. */
  adapter: HarnessAdapter;
  /** Hook and guard handlers. Every handler the agent names must be registered. */
  handlers?: HandlerRegistry | undefined;
  /** Implementations of the agent's function tools (including tool-set tools), by name. */
  tools?: Record<string, ToolImplementation> | undefined;
  /** Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation, sub-agent or remote agent (eval doubles). */
  doubles?: Record<string, ToolImplementation> | undefined;
  /** Decides guard `ask` verdicts. Without one, `ask` denies. */
  approve?: Approver | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  /** Supplies declared environment values (`${env:NAME}`, agent/v1 §10.2). Defaults to environment variables, then the declared default. */
  environment?: EnvironmentResolver | undefined;
  /** The secrets each function-tool binding needs, by tool name: the tool registry's half of agent/v1 §10.1. */
  toolSecrets?: Record<string, string[]> | undefined;
  /** The root a declared workspace is relative to (a worktree, a temp dir). Default the process's working directory. */
  workspaceRoot?: string | undefined;
  /** Extension block appliers by block key, merged over the built-in `persona` and `emoji` ones. */
  extensions?: Record<string, ExtensionApplier> | undefined;
  /** Extension blocks the host deliberately ignores. Any other block without an applier is an error. */
  ignoreExtensions?: string[] | undefined;
  /** Render the prompt further with the session's params, after its `{{params...}}` templates are filled (SPEC.md §5.2). */
  renderPrompt?: ((prompt: string, params: Record<string, unknown>) => string) | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the agent's sessions evaluate (and its sub-agents'), with each guard's verdict and each hook run. */
  observe?: PolicyObserver | undefined;
  /**
   * Telemetry and run tracking for every session. Default: `@crewcompose/otel` when an OTLP endpoint
   * is configured and `@crewcompose/mlops` when the file has an `mlops` block (see defaultInstrumentation).
   * `false` turns both off.
   */
  instrumentation?: Instrumentation[] | false | undefined;
  /** For loading by path: the registry for registry references. */
  registry?: RegistryResolver | undefined;
  /** For loading by path: the lock to hold references to (default: the sibling .lock file). */
  lock?: Lock | false | undefined;
  /** How remote agents (`type: agent` tools with `remote:`) are reached: a fetch, an MCP client. */
  remote?: RemoteOptions | undefined;
  /** Where sessions are kept. Default: a {@link MemorySessionStore} of this agent's own, which is not durable. */
  sessions?: SessionStore | undefined;
  /** Builds each knowledge part's search index. Default: {@link lexicalIndexer}. */
  knowledgeIndexer?: KnowledgeIndexer | undefined;
  /** Redacts a turn before it is stored, after filled secrets have been replaced by their placeholders. */
  redact?: ((turn: TurnRecord) => TurnRecord | Promise<TurnRecord>) | undefined;
  /** The clock memory retention is checked against. Default: the wall clock. */
  now?: () => Date;
  /** The retention a stored session records when the agent file sets none: a crew's `session.retention`, for its members. */
  sessionRetention?: string | undefined;
  /** Summarisers by name, for `model.context.summarizer.handler` (§5.7). Every one the agent names must be registered. */
  summarizers?: Record<string, Summarizer> | undefined;
  /**
   * Fetches URL parts (agent/v1 §5.5), after `before_turn` guards have seen the URL. Without
   * one, a URL part in a turn or a tool result is refused with `MediaError`.
   */
  fetchMedia?: MediaFetcher | undefined;
}

export interface SessionOptions {
  params?: Record<string, unknown>;
  sessionId?: string;
  /** The session or crew run this one is started from, for telemetry. */
  parent?: SessionParent | undefined;
  /** Who the session is for: the ids `user`, `tenant` and `crew` memories are bound to. */
  identity?: Identity | undefined;
  /** Aborts the turn, e.g. a calling session's own wall-clock limit, for a sub-agent run. */
  signal?: AbortSignal;
  /**
   * Where this session's workspace is rooted, and boundaries a parent agent or a crew grants
   * on top of the agent's own: the effective boundary is their intersection (agent/v1 §6.6).
   * `cwd` is a crew override's explicit working directory (relative to `root`), which wins over
   * the agent's own; `inheritedCwd` is a parent's effective one, used only when this agent
   * declares no `workspace.cwd` of its own.
   */
  workspace?: { root?: string | undefined; boundaries?: WorkspaceSpec[] | undefined; cwd?: string | undefined; inheritedCwd?: string | undefined } | undefined;
}

export interface ResumeOptions {
  /** Must match the identity the session started with, when given. */
  identity?: Identity | undefined;
  /** Resume even though the agent file or its lock changed since the session started. Off by default: such a session is refused. */
  allowChanged?: boolean | undefined;
}

/** What a crew adds to a member's session. */
export interface CrewSessionOptions extends SessionOptions {
  /** Appended to the prompt (a member's `overrides.prompt_append`). */
  promptAppend?: string | undefined;
  /** Extra tools, such as a lead's delegate tools. They pass through the agent's tool guards like its own. */
  tools?: BoundTool[] | undefined;
  /** Delegates for the harness to run as native sub-agents. */
  subagents?: SubAgentPlan[] | undefined;
  /** Tighter limits (a member's or template's `overrides.limits`): each cap applies as the smaller of it and the agent's. */
  limits?: Partial<Record<LimitCap, number>> | undefined;
}
