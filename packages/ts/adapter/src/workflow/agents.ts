import { BindingError } from '../errors.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { LimitCap } from '../limits.ts';
import { Agent, type AgentSession } from '../runtime.ts';
import type { ResolvedAgent, WorkspaceSpec } from '../types.ts';
import type { AgentContext, WorkflowCrewOptions } from './options.ts';
import type { ResolvedCrewV2, TemplateSpec } from './types.ts';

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
    environment: options.environment,
    extensions: options.extensions,
    ignoreExtensions: options.ignoreExtensions,
    onHookError: options.onHookError,
    observe: options.observe,
    instrumentation: options.instrumentation,
    sessions: options.sessions,
    sessionRetention: retention,
  });
}

/** What a local member's or template's session starts with: its agent, commands, params and overrides. */
export function sessionSpec(crew: ResolvedCrewV2, kind: 'agent' | 'template', name: string) {
  const member = kind === 'agent' ? crew.members.find((m) => m.name === name) : undefined;
  const template: TemplateSpec | undefined = kind === 'template' ? crew.templates.find((t) => t.name === name) : undefined;
  const local = member?.kind === 'local' ? member : undefined;
  const spec = local ? local.agent : template?.agent;
  if (!spec) throw new BindingError(`no local ${kind === 'agent' ? 'member' : 'template'} "${name}"`);
  const limits: Partial<Record<LimitCap, number>> | undefined = local ? local.overrides.limits : template?.limits;
  const narrow: WorkspaceSpec | undefined = local ? local.overrides.workspace : template?.workspace;
  return {
    spec,
    template,
    commands: (member ? crew.memberCommands[name] : template?.commands) ?? [],
    promptAppend: local ? local.overrides.promptAppend : template?.promptAppend,
    limits,
    narrow,
    params: (local ? local.params : template?.params) ?? {},
  };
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
