import type { HandlerCatalog, HandlerInfo, HandlerKind } from 'crewcompose';
import type { KnowledgeProvider, MemoryProvider } from './memory/types.ts';

export type Verdict = 'allow' | 'deny' | 'ask';

/** What a guard returns: a verdict, optionally with a reason the model or user is shown. */
export type GuardResult = Verdict | { verdict: Verdict; reason?: string };

/** One event as handlers see it. */
export interface PolicyEvent {
  /** Event name, e.g. `before_tool_call`. */
  name: string;
  /** For tool events: the tool's name as the agent knows it (MCP tools use the name their server publishes). */
  tool?: string;
  /** For MCP tool events: the server's key under `mcp`. */
  mcp?: string;
  /** For events caused by a skill. */
  skill?: string;
  /** For memory events (`before_memory_write`, `after_recall`, `on_memory_forget`): the memory's name. */
  memory?: string;
  /** For `after_recall` on a knowledge search: the knowledge source's name. */
  knowledge?: string;
  /** For crew message events: the sender and the recipient. */
  from?: string;
  to?: string;
  /** crew/v2: the command line (program and arguments joined by spaces), for command events. */
  command?: string;
  /** crew/v2: the workflow, stage, gate and trigger the event belongs to. */
  workflow?: string;
  stage?: string;
  gate?: string;
  trigger?: string;
  /** For tool events: the path arguments the call names, relative to the workspace root (agent/v1 §6.6). */
  paths?: { path: string; access: 'read' | 'write' }[];
  /** For tool events: the hosts of the URL arguments the call names. */
  hosts?: string[];
  /** ui@1 events: every component in the UI tree, in walk order. `match: { component }` matches any of them. */
  component?: string[];
  /** Media types of the event's file parts (agent/v1 §5.5): a turn's input, a response, a tool's file arguments or result. */
  media?: string[];
  /** Event payload: `input`, `args`, `result`, `response`, ... depending on the event. */
  data: Record<string, unknown>;
  session: SessionInfo;
}

export interface SessionInfo {
  id: string;
  /** The agent's name, or the crew's for crew events. */
  agent: string;
  params: Record<string, unknown>;
  /**
   * What this session runs inside: the crew run (its id) for a member, or the session and
   * tool call for a sub-agent. Telemetry nests spans by it.
   */
  parent?: SessionParent;
}

/** The session or crew run a session was started from. */
export interface SessionParent {
  /** The parent session's id, or the crew run's. */
  id: string;
  /** The parent's tool call that started this session, for a sub-agent. */
  tool?: string;
}

export type GuardHandler = (event: PolicyEvent, config: Record<string, unknown>) => GuardResult | Promise<GuardResult>;
/** A hook observes an event after the guards have decided; `verdict` is the final one. */
export type HookHandler = (event: PolicyEvent & { verdict: Verdict }, config: Record<string, unknown>) => void | Promise<void>;

/** A crew/v2 gate verdict. `ask` passes the gate on to the next decider. */
export type GateVerdict = 'approve' | 'fix' | 'deny' | 'ask';

/** What a gate decider says: a verdict, why, and for `fix` what to change. */
export interface GateDecision {
  verdict: GateVerdict;
  reason?: string;
  /** Guidance for a `fix` (or conditions on an `approve`). */
  instructions?: string;
  /** Anything else the decider returns, bound with the decision. */
  data?: Record<string, unknown>;
}

/** A gate as its deciders see it. */
export interface GateRequest {
  /** Unique per gate visit, stable across restarts: answer this id. */
  id: string;
  workflow: string;
  key: string;
  gate: string;
  /** The stage that raised the gate, when a stage did. */
  stage?: string;
  question: string;
  /** The gate's `with:`, rendered. */
  context: Record<string, unknown>;
  /** Deciders asked before, that passed it on. */
  passed: string[];
}

/** A crew/v2 gate decider registered by name (`by: [handler:<name>]`). */
export type GateHandler = (request: GateRequest, config: Record<string, unknown>) => GateDecision | GateVerdict | Promise<GateDecision | GateVerdict>;

/** What a judge is asked to assess: one eval attempt (EVALS_SPEC.md §6.4). */
export interface JudgeRequest {
  /** The case's id and the suite it came from. */
  case: { id: string; suite: string; description?: string };
  /** The user turns, or a crew's input. */
  input: unknown;
  /** The attempt's result object (EVALS_SPEC.md §6.1). */
  result: Record<string, unknown>;
  /** What happened, in order (EVALS_SPEC.md §6.2). */
  transcript: Record<string, unknown>[];
}

/** A judge's verdict: `pass` decides the expectation; the rest is reported. */
export interface JudgeResult {
  pass: boolean;
  score?: number;
  label?: string;
  reason?: string;
}

/** An eval judge registered by name (`judge: { handler: <name> }`). */
export type JudgeHandler = (request: JudgeRequest, config: Record<string, unknown>) => JudgeResult | Promise<JudgeResult>;

export interface HandlerOptions {
  description?: string;
  /** JSON Schema for the entry's `with:`. */
  schema?: Record<string, unknown>;
}

interface Registered {
  guard?: GuardHandler;
  hook?: HookHandler;
  gate?: GateHandler;
  memory?: MemoryProvider;
  knowledge?: KnowledgeProvider;
  judge?: JudgeHandler;
  options: HandlerOptions;
}

/**
 * The named hook, guard, gate and judge handlers and memory and knowledge providers a host registers. Agent and crew files name them;
 * this registry binds those names to code and publishes the matching handlers/v1
 * catalogue so unknown names fail when the agent is loaded.
 */
export class HandlerRegistry {
  readonly #handlers = new Map<string, Registered>();

  /** Register a guard handler. */
  guard(name: string, handler: GuardHandler, options: HandlerOptions = {}): this {
    this.#entry(name, options).guard = handler;
    return this;
  }

  /** Register a hook handler. */
  hook(name: string, handler: HookHandler, options: HandlerOptions = {}): this {
    this.#entry(name, options).hook = handler;
    return this;
  }

  /** Register a crew/v2 gate decider. */
  gate(name: string, handler: GateHandler, options: HandlerOptions = {}): this {
    this.#entry(name, options).gate = handler;
    return this;
  }

  /** Register a memory provider, named by `memory.<name>.provider` (its `schema` checks the memory's `with:`). */
  memory(name: string, provider: MemoryProvider, options: HandlerOptions = {}): this {
    this.#entry(name, options).memory = provider;
    return this;
  }

  /** Register a knowledge provider (a live store), named by `knowledge.<name>.provider`. */
  knowledge(name: string, provider: KnowledgeProvider, options: HandlerOptions = {}): this {
    this.#entry(name, options).knowledge = provider;
    return this;
  }

  getMemory(name: string): MemoryProvider | undefined {
    return this.#handlers.get(name)?.memory;
  }

  getKnowledge(name: string): KnowledgeProvider | undefined {
    return this.#handlers.get(name)?.knowledge;
  }

  /** Register an eval judge. */
  judge(name: string, handler: JudgeHandler, options: HandlerOptions = {}): this {
    this.#entry(name, options).judge = handler;
    return this;
  }

  getJudge(name: string): JudgeHandler | undefined {
    return this.#handlers.get(name)?.judge;
  }

  getGate(name: string): GateHandler | undefined {
    return this.#handlers.get(name)?.gate;
  }

  getGuard(name: string): GuardHandler | undefined {
    return this.#handlers.get(name)?.guard;
  }

  getHook(name: string): HookHandler | undefined {
    return this.#handlers.get(name)?.hook;
  }

  /** The handlers/v1 catalogue for validation. */
  catalog(): HandlerCatalog {
    const catalog: HandlerCatalog = {};
    for (const [name, { guard, hook, gate, judge, memory, knowledge, options }] of this.#handlers) {
      const kinds: HandlerKind[] = [];
      if (hook) kinds.push('hook');
      if (guard) kinds.push('guard');
      if (gate) kinds.push('gate');
      if (judge) kinds.push('judge');
      if (memory) kinds.push('memory');
      if (knowledge) kinds.push('knowledge');
      const info: HandlerInfo = { kinds };
      if (options.description !== undefined) info.description = options.description;
      if (options.schema !== undefined) info.schema = options.schema;
      catalog[name] = info;
    }
    return catalog;
  }

  #entry(name: string, options: HandlerOptions): Registered {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`invalid handler name "${name}"`);
    let entry = this.#handlers.get(name);
    if (!entry) {
      entry = { options: {} };
      this.#handlers.set(name, entry);
    }
    entry.options = { ...entry.options, ...options };
    return entry;
  }
}
