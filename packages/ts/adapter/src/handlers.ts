import type { HandlerCatalog, HandlerInfo, HandlerKind } from 'agentspec';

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
  /** For crew message events: the sender and the recipient. */
  from?: string;
  to?: string;
  /** Event payload: `input`, `args`, `result`, `response`, ... depending on the event. */
  data: Record<string, unknown>;
  session: SessionInfo;
}

export interface SessionInfo {
  id: string;
  /** The agent's name, or the crew's for crew events. */
  agent: string;
  params: Record<string, unknown>;
}

export type GuardHandler = (event: PolicyEvent, config: Record<string, unknown>) => GuardResult | Promise<GuardResult>;
/** A hook observes an event after the guards have decided; `verdict` is the final one. */
export type HookHandler = (event: PolicyEvent & { verdict: Verdict }, config: Record<string, unknown>) => void | Promise<void>;

export interface HandlerOptions {
  description?: string;
  /** JSON Schema for the entry's `with:`. */
  schema?: Record<string, unknown>;
}

interface Registered {
  guard?: GuardHandler;
  hook?: HookHandler;
  options: HandlerOptions;
}

/**
 * The named hook and guard handlers a host registers. Agent files name handlers;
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

  getGuard(name: string): GuardHandler | undefined {
    return this.#handlers.get(name)?.guard;
  }

  getHook(name: string): HookHandler | undefined {
    return this.#handlers.get(name)?.hook;
  }

  /** The handlers/v1 catalogue for validation. */
  catalog(): HandlerCatalog {
    const catalog: HandlerCatalog = {};
    for (const [name, { guard, hook, options }] of this.#handlers) {
      const kinds: HandlerKind[] = [];
      if (hook) kinds.push('hook');
      if (guard) kinds.push('guard');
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
