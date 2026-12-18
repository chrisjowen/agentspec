import type { HandlerRegistry } from '../handlers.ts';
import { Agent, type AgentSession } from '../runtime.ts';
import type { ResolvedAgent } from '../types.ts';
import type { AgentContext, WorkflowCrewOptions } from './options.ts';

/** Bind an agent to the harness the host gives for this context. */
export async function bindAgent(agent: ResolvedAgent, context: AgentContext, options: WorkflowCrewOptions & { handlers: HandlerRegistry }): Promise<Agent> {
  return Agent.bind(agent, {
    adapter: typeof options.adapter === 'function' ? options.adapter(context) : options.adapter,
    handlers: options.handlers,
    tools: options.tools,
    doubles: options.doubles,
    approve: options.approve,
    secrets: options.secrets,
    environment: options.environment,
    extensions: options.extensions,
    ignoreExtensions: options.ignoreExtensions,
    onHookError: options.onHookError,
    observe: options.observe,
    instrumentation: options.instrumentation,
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
