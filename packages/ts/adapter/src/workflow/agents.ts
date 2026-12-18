import type { HandlerRegistry } from '../handlers.ts';
import { Agent, type AgentSession } from '../runtime.ts';
import type { ResolvedAgent } from '../types.ts';
import type { AgentContext, WorkflowCrewOptions } from './options.ts';

/**
 * Bind an agent to the harness the host gives for this context. `retention` is the crew's
 * `session.retention`, which its sessions record when the agent file sets none of its own.
 */
export async function bindAgent(agent: ResolvedAgent, context: AgentContext, options: WorkflowCrewOptions & { handlers: HandlerRegistry }, retention: string | undefined): Promise<Agent> {
  return Agent.bind(agent, {
    adapter: typeof options.adapter === 'function' ? options.adapter(context) : options.adapter,
    handlers: options.handlers,
    tools: options.tools,
    doubles: options.doubles,
    approve: options.approve,
    secrets: options.secrets,
    extensions: options.extensions,
    ignoreExtensions: options.ignoreExtensions,
    onHookError: options.onHookError,
    observe: options.observe,
    instrumentation: options.instrumentation,
    sessions: options.sessions,
    sessionRetention: retention,
  });
}

export interface Slot {
  release(): void;
}

/** A counting semaphore for a template's `max`. */
export class Slots {
  readonly #max: number;
  #used = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(max: number) {
    this.#max = max;
  }

  async acquire(): Promise<Slot> {
    if (this.#used >= this.#max) await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#used += 1;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        this.#used -= 1;
        this.#waiting.shift()?.();
      },
    };
  }
}

export interface LiveSession {
  session: AgentSession;
  slot?: Slot;
  instance: string;
}
