import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { RegistryResolver, Lock } from 'agentspec';
import type { BoundTool, HarnessAdapter, ToolImplementation } from '../adapter.ts';
import { BindingError, SessionDeniedError } from '../errors.ts';
import type { ExtensionApplier } from '../extensions.ts';
import { HandlerRegistry, type GateDecision, type GateRequest } from '../handlers.ts';
import { globMatch, Policy, type Approver, type HookFailure, type PolicyObserver, type Subject } from '../policy.ts';
import { Agent, envSecrets, type AgentSession, type SecretResolver } from '../runtime.ts';
import type { ResolvedAgent } from '../types.ts';
import { runCommand, type CommandResult } from './command.ts';
import { loadCrewV2 } from './load.ts';
import { InstanceTimeout, instanceScope, runPipeline, summarise, type PipelineHost, type StepContext } from './pipeline.ts';
import { MemoryStateStore, type StateStore } from './state.ts';
import { lookup, render, renderText, stringify, type Scope } from './template.ts';
import type { GateSpec, InstanceRecord, RecordedDecision, ResolvedCrewV2, StepSpec, TriggerSpec, Verdict, WorkflowEvent } from './types.ts';

/** A gate put to a person: its request, and the verdicts they may give. */
export interface HumanRequest extends GateRequest {
  verdicts: Verdict[];
}

/**
 * How the host reaches a person for a `human` gate decider. `ask` may take hours; after a
 * restart the runtime asks again with the same `request.id`, so a channel that persists its
 * questions answers a repeated id from what it already has.
 */
export interface HumanChannel {
  ask(request: HumanRequest, signal: AbortSignal): Promise<GateDecision>;
}

/** Which agent a harness is wanted for: a member, or a template's instance for a key. */
export interface AgentContext {
  kind: 'member' | 'template';
  name: string;
  /** The template instance's key, or the workflow instance's key for a member. */
  key: string;
  workflow: string;
  /** The template step's rendered `cwd`, where the instance should work. */
  cwd?: string;
  agent: ResolvedAgent;
}

/** A message for the crew's `message` triggers. */
export interface CrewMessage {
  from: string;
  text: string;
  data?: unknown;
  id?: string;
}

/** Something that happened in the crew, as `onEvent` sees it. */
export type CrewActivity = WorkflowEvent & { workflow?: string; key?: string };

export interface WorkflowCrewOptions {
  /** The harness agents run on: one for all, or one per member or template instance. */
  adapter: HarnessAdapter | ((context: AgentContext) => HarnessAdapter);
  /** Hook, guard and gate handlers, for the crew and for every agent. */
  handlers?: HandlerRegistry | undefined;
  /** Function tool implementations for the agents' own function tools, by tool name. */
  tools?: Record<string, ToolImplementation> | undefined;
  /** Decides guard `ask` verdicts (for example a `before_command` guard that asks). */
  approve?: Approver | undefined;
  /** Reaches a person for `human` gate deciders. Required when any gate names `human`. */
  human?: HumanChannel | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  /** Values for the crew's `params`. */
  params?: Record<string, unknown> | undefined;
  /** Where instances are kept. Default in memory; a crew with `state.durable: true` needs a durable store. */
  store?: StateStore | undefined;
  /** Where commands' relative working directories resolve from. Default the crew file's directory. */
  baseDir?: string | undefined;
  /** The environment commands start from. Default the runtime's own. */
  env?: NodeJS.ProcessEnv | undefined;
  extensions?: Record<string, ExtensionApplier> | undefined;
  ignoreExtensions?: string[] | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the crew and its agents evaluate. */
  observe?: PolicyObserver | undefined;
  /** Sees every entry written to an instance's event log, and the crew's own activity. */
  onEvent?: ((event: CrewActivity) => void) | undefined;
  /** Crew pattern runners. Default: supervisor@1. */
  patterns?: Record<string, CrewPatternRunner> | undefined;
  registry?: RegistryResolver | undefined;
  lock?: Lock | false | undefined;
}

/** What a crew pattern runner may do when a trigger wakes the crew. */
export interface PatternContext {
  crew: ResolvedCrewV2;
  params: Record<string, unknown>;
  trigger: unknown;
  /** Run a step outside any instance (for example the supervisor's intake). */
  runStep(step: StepSpec, scope: Scope): Promise<unknown>;
  /** Every instance in the store. */
  instances(): Promise<InstanceRecord[]>;
  /** Instances running now, in this process. */
  active(): number;
  /** Start an instance (without waiting for it). Returns false when one with the key exists. */
  start(workflow: string, input: unknown, options: { key: string; trigger?: unknown }): Promise<boolean>;
  log(type: string, fields?: Record<string, unknown>): void;
}

/** Implements a crew pattern (`pattern:`): what the crew does when a trigger without `start` wakes it. */
export type CrewPatternRunner = (context: PatternContext) => Promise<void>;

/** supervisor@1: run the intake, start the dispatch workflow for each new item, up to `limits.max_in_flight`. */
export const supervisor: CrewPatternRunner = async (context) => {
  const block = context.crew.block as {
    intake: { do: string; with?: Record<string, unknown>; items?: string };
    dispatch: { start: string; key: string; input?: Record<string, unknown> };
  };
  const scope: Scope = { params: context.params, trigger: context.trigger };
  const [kind, target] = block.intake.do.split(':') as ['command' | 'workflow', string];
  const value = await context.runStep({ kind, target, ...(block.intake.with ? { with: block.intake.with } : {}) }, scope);
  const found = block.intake.items ? lookup(value, block.intake.items) : value;
  // CLIs that print a table often print a sentence instead when it is empty: that is no work.
  const items = Array.isArray(found) ? found : [];
  if (!Array.isArray(found)) context.log('intake_not_a_list', { do: block.intake.do, value: summarise(found) });
  const workflow = block.dispatch.start.slice('workflow:'.length);
  const known = new Set((await context.instances()).filter((r) => r.workflow === workflow).map((r) => r.key));
  const max = context.crew.limits.maxInFlight ?? Number.POSITIVE_INFINITY;
  let started = 0;
  for (const item of items) {
    const itemScope = { item, params: context.params };
    const key = renderText(block.dispatch.key, itemScope);
    if (known.has(key)) continue;
    if (context.active() >= max) {
      context.log('dispatch_deferred', { workflow, key, reason: `max_in_flight ${max} reached` });
      break;
    }
    const input = block.dispatch.input ? render(block.dispatch.input, itemScope) : { item };
    if (await context.start(workflow, input, { key, trigger: context.trigger })) started += 1;
    known.add(key);
  }
  context.log('intake', { items: items.length, started });
};

/**
 * Load (if given a path), validate and bind a crew/v2 crew. Fails before anything runs if the
 * file is invalid, an agent cannot be bound, a gate needs a person and no human channel is
 * given, the pattern has no runner, or the crew asks for durable state on a store that is not.
 */
export async function createWorkflowCrew(source: string | ResolvedCrewV2, options: WorkflowCrewOptions): Promise<WorkflowCrew> {
  const handlers = options.handlers ?? new HandlerRegistry();
  const crew = typeof source === 'string' ? await loadCrewV2(source, { registry: options.registry, handlers: handlers.catalog(), lock: options.lock }) : source;
  const store = options.store ?? new MemoryStateStore();
  if (crew.durable && !store.durable) throw new BindingError(`crew "${crew.name}" asks for durable state, and the store given is not durable`);
  const patterns: Record<string, CrewPatternRunner> = { 'supervisor@1': supervisor, ...options.patterns };
  const runner = patterns[`${crew.pattern.id}@${crew.pattern.version.split('.')[0]}`];
  if (!runner) throw new BindingError(`no runner is registered for crew pattern ${crew.pattern.ref}; register one in patterns`);
  const needsHuman = Object.values(crew.workflows).some((w) => Object.values(w.gates).some((g) => g.by.includes('human')));
  if (needsHuman && !options.human) throw new BindingError(`crew "${crew.name}" has gates a person decides (by: human), and no human channel is given`);
  for (const workflow of Object.values(crew.workflows)) {
    for (const gate of Object.values(workflow.gates)) {
      for (const decider of gate.by) {
        if (decider.startsWith('handler:') && !handlers.getGate(decider.slice('handler:'.length))) {
          throw new BindingError(`gate "${gate.name}" of workflow "${workflow.name}" names gate handler "${decider.slice(8)}", which is not registered`);
        }
      }
    }
  }
  if (crew.members.some((m) => m.kind === 'remote')) throw new BindingError(`crew "${crew.name}": remote members are not supported by this runtime's crew/v2 workflows yet`);
  const bound = { ...options, handlers };
  // Bind every member and template once now, so an agent its harness cannot carry fails here, before anything runs.
  const agents = new Map<string, Agent>();
  for (const member of crew.members) {
    if (member.kind === 'local') agents.set(`agent:${member.name}`, await bindAgent(member.agent, { kind: 'member', name: member.name, key: '', workflow: '', agent: member.agent }, bound));
  }
  for (const template of crew.templates) {
    agents.set(`template:${template.name}`, await bindAgent(template.agent, { kind: 'template', name: template.name, key: '', workflow: '', agent: template.agent }, bound));
  }
  return new WorkflowCrew(crew, bound, store, runner, agents);
}

/** Bind an agent to the harness the host gives for this context. */
async function bindAgent(agent: ResolvedAgent, context: AgentContext, options: WorkflowCrewOptions & { handlers: HandlerRegistry }): Promise<Agent> {
  return Agent.bind(agent, {
    adapter: typeof options.adapter === 'function' ? options.adapter(context) : options.adapter,
    handlers: options.handlers,
    tools: options.tools,
    approve: options.approve,
    secrets: options.secrets,
    extensions: options.extensions,
    ignoreExtensions: options.ignoreExtensions,
    onHookError: options.onHookError,
    observe: options.observe,
  });
}

interface Slot {
  release(): void;
}

/** A counting semaphore for a template's `max`. */
class Slots {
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

interface LiveSession {
  session: AgentSession;
  slot?: Slot;
  instance: string;
}

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/** A bound crew/v2 crew. `start` it to run its triggers, or drive it with `run`, `wake` and `deliver`. */
export class WorkflowCrew {
  readonly definition: ResolvedCrewV2;
  readonly store: StateStore;
  readonly #options: WorkflowCrewOptions & { handlers: HandlerRegistry };
  readonly #runner: CrewPatternRunner;
  /** Agents bound at creation, by `agent:<member>` and `template:<name>`. */
  readonly #agents: Map<string, Agent>;
  readonly #policy: Policy;
  readonly #params: Record<string, unknown>;
  readonly #running = new Map<string, Promise<InstanceRecord>>();
  readonly #sessions = new Map<string, LiveSession>();
  readonly #slots = new Map<string, Slots>();
  readonly #timers: NodeJS.Timeout[] = [];
  #controller = new AbortController();
  #waking: Promise<void> | undefined;
  #wakeAgain = false;
  #spend = { day: utcDay(Date.now()), usd: 0 };
  #started = false;

  constructor(
    definition: ResolvedCrewV2,
    options: WorkflowCrewOptions & { handlers: HandlerRegistry },
    store: StateStore,
    runner: CrewPatternRunner,
    agents: Map<string, Agent>,
  ) {
    this.definition = definition;
    this.#options = options;
    this.store = store;
    this.#runner = runner;
    this.#agents = agents;
    this.#params = options.params ?? {};
    this.#policy = new Policy(definition, { id: randomUUID(), agent: definition.name, params: this.#params }, {
      handlers: options.handlers,
      approve: options.approve,
      onHookError: options.onHookError,
      observe: options.observe,
    });
    for (const template of definition.templates) if (template.max !== undefined) this.#slots.set(template.name, new Slots(template.max));
    for (const [name, schema] of Object.entries(definition.params)) {
      if (!(name in this.#params) && (schema as { default?: unknown }).default !== undefined) this.#params[name] = (schema as { default?: unknown }).default;
    }
  }

  /** Today's (UTC) model spend reported by agent steps, in USD. */
  get spentUsd(): number {
    if (this.#spend.day !== utcDay(Date.now())) this.#spend = { day: utcDay(Date.now()), usd: 0 };
    return this.#spend.usd;
  }

  #emit(event: CrewActivity): void {
    try {
      this.#options.onEvent?.(event);
    } catch {
      // An observer never changes the outcome.
    }
  }

  /**
   * Start the crew: run `on_crew_start`, resume every instance the store holds as running or
   * waiting, arm the schedule triggers, and fire those that fire immediately.
   */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#controller = new AbortController();
    const start = await this.#policy.evaluate('on_crew_start', { params: this.#params });
    if (start.verdict === 'deny') throw new SessionDeniedError('on_crew_start', start.reason);
    for (const record of await this.store.list()) {
      if (record.status !== 'running' && record.status !== 'waiting') continue;
      if (record.parent) continue; // a nested instance resumes with its parent
      if (this.#running.has(`${record.workflow}\0${record.key}`)) continue;
      this.#emit({ at: new Date().toISOString(), type: 'resume', workflow: record.workflow, key: record.key });
      this.#launch(record);
    }
    for (const trigger of this.definition.triggers) {
      if (trigger.on !== 'schedule' || trigger.everyMs === undefined) continue;
      const timer = setInterval(() => void this.fire(trigger, { id: trigger.id, at: new Date().toISOString() }), trigger.everyMs);
      this.#timers.push(timer);
      if (trigger.immediately) void this.fire(trigger, { id: trigger.id, at: new Date().toISOString() });
    }
  }

  /** Stop: disarm triggers, stop every running instance where it is (it resumes on the next start) and end every session. */
  async stop(): Promise<void> {
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    this.#controller.abort();
    await Promise.allSettled([...this.#running.values()]);
    await Promise.allSettled([...this.#sessions.values()].map(({ session }) => session.close()));
    this.#sessions.clear();
    if (this.#started) await this.#policy.evaluate('on_crew_end', {});
    this.#started = false;
  }

  /** Wait until no instance is running in this process. */
  async idle(): Promise<void> {
    while (this.#running.size > 0 || this.#waking) {
      await Promise.allSettled([...this.#running.values(), ...(this.#waking ? [this.#waking] : [])]);
    }
  }

  /** Deliver a message to the crew's `message` triggers. */
  async deliver(message: CrewMessage): Promise<void> {
    const payload = { id: message.id ?? randomUUID(), from: message.from, text: message.text, ...(message.data !== undefined ? { data: message.data } : {}) };
    for (const trigger of this.definition.triggers) {
      if (trigger.on !== 'message') continue;
      if (trigger.from && !trigger.from.some((glob) => globMatch(glob, message.from))) continue;
      await this.fire(trigger, payload);
    }
  }

  /** A trigger fired: `on_trigger`, then start its workflow or wake the crew's pattern. */
  async fire(trigger: TriggerSpec, payload: Record<string, unknown>): Promise<void> {
    const decision = await this.#policy.evaluate('on_trigger', { trigger: trigger.id, payload }, { trigger: trigger.id, ...(typeof payload.from === 'string' ? { from: payload.from } : {}) });
    this.#emit({ at: new Date().toISOString(), type: 'trigger', trigger: trigger.id, verdict: decision.verdict });
    if (decision.verdict === 'deny') return;
    if (trigger.start === undefined) return this.wake(payload);
    try {
      const input = trigger.input ? render(trigger.input, { trigger: payload, params: this.#params }) : payload;
      const key = this.#instanceKey(trigger.start, input, payload);
      await this.#startInstance(trigger.start, input, key, payload);
    } catch (error) {
      this.#emit({ at: new Date().toISOString(), type: 'trigger_failed', trigger: trigger.id, message: (error as Error).message });
    }
  }

  /** Wake the crew's pattern (as a trigger without `start` does). Wakes that arrive while one runs are folded into one more run. */
  async wake(trigger: unknown = { id: 'wake', at: new Date().toISOString() }): Promise<void> {
    if (this.#waking) {
      this.#wakeAgain = true;
      return this.#waking;
    }
    this.#waking = (async () => {
      do {
        this.#wakeAgain = false;
        try {
          await this.#runner(this.#patternContext(trigger));
        } catch (error) {
          this.#emit({ at: new Date().toISOString(), type: 'wake_failed', message: (error as Error).message });
        }
      } while (this.#wakeAgain && !this.#controller.signal.aborted);
    })();
    try {
      await this.#waking;
    } finally {
      this.#waking = undefined;
    }
  }

  /** Run a workflow instance to its end (or return the existing instance for its key). */
  async run(workflow: string, input: unknown, options: { key?: string; trigger?: unknown } = {}): Promise<InstanceRecord> {
    const key = options.key ?? this.#instanceKey(workflow, input, options.trigger);
    await this.#startInstance(workflow, input, key, options.trigger);
    const running = this.#running.get(`${workflow}\0${key}`);
    if (running) return running;
    return (await this.store.load(workflow, key))!;
  }

  #patternContext(trigger: unknown): PatternContext {
    return {
      crew: this.definition,
      params: this.#params,
      trigger,
      runStep: (step, scope) => this.#runLooseStep(step, scope),
      instances: () => this.store.list(),
      active: () => this.#running.size,
      start: (workflow, input, options) => this.#startInstance(workflow, input, options.key, options.trigger),
      log: (type, fields = {}) => this.#emit({ at: new Date().toISOString(), type, ...fields }),
    };
  }

  #instanceKey(workflow: string, input: unknown, trigger: unknown): string {
    const spec = this.definition.workflows[workflow];
    if (!spec) throw new BindingError(`no workflow "${workflow}"`);
    return spec.key ? renderText(spec.key, { input, params: this.#params, trigger }) : randomUUID();
  }

  async #startInstance(workflow: string, input: unknown, key: string, trigger: unknown, parent?: InstanceRecord): Promise<boolean> {
    const spec = this.definition.workflows[workflow];
    if (!spec) throw new BindingError(`no workflow "${workflow}"`);
    if (this.#running.has(`${workflow}\0${key}`) || (await this.store.load(workflow, key))) return false;
    if (spec.input) {
      const validate = new Ajv2020({ allErrors: true, strict: false, validateFormats: false }).compile(spec.input);
      if (!validate(input)) throw new BindingError(`input for workflow "${workflow}" is invalid: ${(validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`);
    }
    const now = new Date().toISOString();
    const record: InstanceRecord = {
      workflow,
      key,
      status: 'running',
      input,
      ...(trigger !== undefined ? { trigger } : {}),
      bindings: {},
      gates: {},
      cursor: { phase: 'stage', stage: 0 },
      runs: 0,
      routes: {},
      visits: {},
      done: {},
      thenDone: {},
      costUsd: 0,
      startedAt: now,
      updatedAt: now,
      ...(parent ? { parent: { workflow: parent.workflow, key: parent.key } } : {}),
    };
    const start = await this.#policy.evaluate('on_workflow_start', { workflow, key, input }, { workflow });
    if (start.verdict === 'deny') {
      record.status = 'failed';
      record.error = `on_workflow_start refused it: ${start.reason ?? 'denied'}`;
      record.cursor = { phase: 'end', status: 'failed', error: record.error };
      record.endedAt = now;
      await this.store.save(record);
      return false;
    }
    await this.store.save(record);
    await this.#log(record, 'workflow_start', { input: summarise(input) });
    if (!parent) this.#launch(record);
    return true;
  }

  #launch(record: InstanceRecord): Promise<InstanceRecord> {
    const id = `${record.workflow}\0${record.key}`;
    const spec = this.definition.workflows[record.workflow]!;
    const controller = new AbortController();
    const onStop = () => controller.abort();
    this.#controller.signal.addEventListener('abort', onStop, { once: true });
    // The timeout counts from the instance's start, across restarts.
    const timeoutMs = spec.timeoutMs ?? this.definition.limits.timeoutMs;
    const timer =
      timeoutMs !== undefined
        ? setTimeout(() => controller.abort(new InstanceTimeout(`workflow "${spec.name}" ran past its timeout`)), Math.max(0, Date.parse(record.startedAt) + timeoutMs - Date.now()))
        : undefined;
    const run = runPipeline(record, spec, this.#params, this.#host(), controller.signal).finally(() => {
        if (timer) clearTimeout(timer);
        this.#controller.signal.removeEventListener('abort', onStop);
        this.#running.delete(id);
        // A finished instance frees a slot: let the pattern take more work.
      if (this.#started && !this.#controller.signal.aborted) void this.wake({ id: 'instance-ended', at: new Date().toISOString() });
    });
    this.#running.set(id, run);
    return run;
  }

  #host(): PipelineHost {
    return {
      limits: this.definition.limits,
      runStep: (step, scope, context) => this.#runStep(step, scope, context),
      decide: (gate, scope, context) => this.#decide(gate, scope, context),
      save: async (record) => {
        record.updatedAt = new Date().toISOString();
        await this.store.save(record);
      },
      log: (record, type, fields) => this.#log(record, type, fields),
      evaluate: (event, data, subject) => this.#policy.evaluate(event, data, subject),
      release: (record) => this.#closeSessions(record),
    };
  }

  async #log(record: InstanceRecord, type: string, fields: Record<string, unknown> = {}): Promise<void> {
    const event: WorkflowEvent = { at: new Date().toISOString(), type, ...fields };
    await this.store.append(record.workflow, record.key, event);
    this.#emit({ ...event, workflow: record.workflow, key: record.key });
  }

  /** A step outside any instance: the pattern's intake. */
  async #runLooseStep(step: StepSpec, scope: Scope): Promise<unknown> {
    if (step.kind === 'command') {
      const command = this.definition.commands[step.target]!;
      const result = await runCommand(command, {
        scope,
        args: (render(step.with ?? {}, scope) as Record<string, unknown>) ?? {},
        baseDir: this.#baseDir(),
        policy: this.#policy,
        subject: {},
        secrets: this.#options.secrets ?? envSecrets,
        env: this.#options.env,
        signal: this.#controller.signal,
      });
      return result.value;
    }
    if (step.kind === 'workflow') {
      const record = await this.run(step.target, render(step.with ?? {}, scope));
      if (record.status !== 'done') throw new Error(`workflow "${step.target}" ${record.status}: ${record.error ?? ''}`);
      return record.output;
    }
    throw new BindingError(`a ${step.kind}: step cannot run outside a workflow`);
  }

  #baseDir(): string {
    return this.#options.baseDir ?? (this.definition.path ? dirname(this.definition.path) : process.cwd());
  }

  async #runStep(step: StepSpec, scope: Scope, context: StepContext): Promise<unknown> {
    const { record } = context;
    const subject: Subject = { workflow: record.workflow, ...(context.stage ? { stage: context.stage } : {}), ...(context.gate ? { gate: context.gate } : {}) };
    switch (step.kind) {
      case 'command': {
        const command = this.definition.commands[step.target]!;
        const args = render(step.with ?? {}, scope) as Record<string, unknown>;
        const idempotency = command.idempotency ? renderText(command.idempotency, { ...scope, args }) : undefined;
        if (idempotency !== undefined && Object.hasOwn(record.done, idempotency)) {
          await this.#log(record, 'command_reused', { command: command.name, idempotency });
          return record.done[idempotency];
        }
        let result: CommandResult;
        try {
          result = await runCommand(command, {
            scope,
            args,
            cwd: step.cwd !== undefined ? renderText(step.cwd, scope) : undefined,
            baseDir: this.#baseDir(),
            policy: this.#policy,
            subject,
            secrets: this.#options.secrets ?? envSecrets,
            data: { key: record.key, gates: record.gates },
            env: this.#options.env,
            signal: context.signal,
          });
        } catch (error) {
          await this.#log(record, 'command_failed', { command: command.name, ...(context.stage ? { stage: context.stage } : {}), message: (error as Error).message });
          throw error;
        }
        await this.#log(record, 'command', { command: command.name, argv: result.argv, exit: result.exit, ms: result.durationMs, ...(context.stage ? { stage: context.stage } : {}), value: summarise(result.value) });
        if (idempotency !== undefined) record.done[idempotency] = result.value;
        return result.value;
      }
      case 'agent':
      case 'template': {
        const prompt = renderText(step.prompt ?? '', scope);
        const reply = await this.#ask(step, prompt, scope, context);
        return reply;
      }
      case 'workflow': {
        const input = render(step.with ?? {}, scope);
        const key = `${record.key}/${context.stage ?? context.gate ?? 'step'}`;
        let child = await this.store.load(step.target, key);
        if (!child) {
          await this.#startInstance(step.target, input, key, record.trigger, record);
          child = (await this.store.load(step.target, key))!;
        }
        if (child.status === 'running' || child.status === 'waiting') {
          child = await runPipeline(child, this.definition.workflows[step.target]!, this.#params, this.#host(), context.signal);
        }
        if (child.status !== 'done') throw new Error(`workflow "${step.target}" (${key}) ${child.status}${child.error ? `: ${child.error}` : ''}`);
        return child.output;
      }
      default:
        throw new BindingError(`a ${step.kind}: step is not run as a step`);
    }
  }

  /** Send an agent or template step's prompt through the crew's message guards to the right session. */
  async #ask(step: StepSpec, prompt: string, scope: Scope, context: StepContext): Promise<{ text: string; cost_usd?: number }> {
    const { record } = context;
    const budget = this.definition.limits.budgetUsd;
    if (budget !== undefined && this.spentUsd >= budget) throw new Error(`the crew's daily model budget (${budget} USD) is spent`);
    const to = step.target;
    const before = await this.#policy.evaluate('before_message', { content: prompt }, { from: 'coordinator', to, workflow: record.workflow, ...(context.stage ? { stage: context.stage } : {}) });
    if (before.verdict === 'deny') throw new Error(`message to ${to} was denied: ${before.reason ?? 'denied'}`);
    const key = step.kind === 'template' && step.key !== undefined ? renderText(step.key, scope) : record.key;
    const cwd = step.cwd !== undefined ? renderText(step.cwd, scope) : undefined;
    const live = await this.#session(step.kind as 'agent' | 'template', to, key, cwd, record);
    const turn = await live.session.turn(prompt);
    if (turn.status !== 'ok') throw new Error(`${to} did not answer: ${turn.reason}`);
    const cost = turn.costUsd ?? 0;
    this.#spend = { day: utcDay(Date.now()), usd: this.spentUsd + cost };
    record.costUsd += cost;
    const after = await this.#policy.evaluate('after_message', { content: turn.text }, { from: to, to: 'coordinator', workflow: record.workflow, ...(context.stage ? { stage: context.stage } : {}) });
    if (after.verdict === 'deny') throw new Error(`the answer from ${to} was withheld: ${after.reason ?? 'denied'}`);
    await this.#log(record, 'agent', { to, key, ...(context.stage ? { stage: context.stage } : {}), cost_usd: cost, text: summarise(turn.text) });
    return { text: turn.text, ...(turn.costUsd !== undefined ? { cost_usd: turn.costUsd } : {}) };
  }

  async #session(kind: 'agent' | 'template', name: string, key: string, cwd: string | undefined, record: InstanceRecord): Promise<LiveSession> {
    const id = `${kind}:${name}\0${key}`;
    const existing = this.#sessions.get(id);
    if (existing) return existing;
    const member = kind === 'agent' ? this.definition.members.find((m) => m.name === name) : undefined;
    const template = kind === 'template' ? this.definition.templates.find((t) => t.name === name) : undefined;
    const spec = member?.kind === 'local' ? member.agent : template?.agent;
    if (!spec) throw new BindingError(`no local ${kind === 'agent' ? 'member' : 'template'} "${name}"`);
    const context: AgentContext = { kind: kind === 'agent' ? 'member' : 'template', name, key, workflow: record.workflow, agent: spec, ...(cwd !== undefined ? { cwd } : {}) };
    // One harness for all: the agent bound at creation. A harness per context: bind it for this one.
    const agent = typeof this.#options.adapter === 'function' ? await bindAgent(spec, context, this.#options) : this.#agents.get(`${kind}:${name}`)!;
    const slot = template ? await this.#slots.get(name)?.acquire() : undefined;
    const commands = (member ? this.definition.memberCommands[name] : template?.commands) ?? [];
    try {
      const promptAppend = member?.kind === 'local' ? member.overrides.promptAppend : template?.promptAppend;
      const session = await agent.startSession({
        params: (member?.kind === 'local' ? member.params : template?.params) ?? {},
        ...(promptAppend !== undefined ? { promptAppend } : {}),
        tools: commands.map((command) => this.#commandTool(command, record)),
      });
      const live: LiveSession = { session, instance: `${record.workflow}\0${record.key}`, ...(slot ? { slot } : {}) };
      this.#sessions.set(id, live);
      await this.#log(record, 'session_start', { [kind === 'agent' ? 'member' : 'template']: name, key, ...(cwd !== undefined ? { cwd } : {}) });
      return live;
    } catch (error) {
      slot?.release();
      throw error;
    }
  }

  /** A declared command as an agent tool: its params are the tool's parameters, and the call passes `before_command` like any step. */
  #commandTool(name: string, record: InstanceRecord): BoundTool {
    const command = this.definition.commands[name]!;
    return {
      name,
      description: command.description ?? `Runs ${command.run} ${command.args.filter((a) => typeof a === 'string').join(' ')}`,
      parameters: { type: 'object', properties: command.params, required: Object.keys(command.params), additionalProperties: false },
      kind: 'function',
      invoke: async (args, signal) => {
        const result = await runCommand(command, {
          scope: instanceScope(record, this.#params),
          args,
          baseDir: this.#baseDir(),
          policy: this.#policy,
          subject: { workflow: record.workflow },
          secrets: this.#options.secrets ?? envSecrets,
          data: { key: record.key, gates: record.gates, tool: true },
          env: this.#options.env,
          signal,
        });
        await this.#log(record, 'command', { command: name, argv: result.argv, exit: result.exit, ms: result.durationMs, tool: true });
        return stringify(result.value);
      },
    };
  }

  async #closeSessions(record: InstanceRecord): Promise<void> {
    const instance = `${record.workflow}\0${record.key}`;
    for (const [id, live] of [...this.#sessions]) {
      if (live.instance !== instance) continue;
      this.#sessions.delete(id);
      live.slot?.release();
      try {
        await live.session.close();
      } catch {
        // Already gone.
      }
    }
  }

  /** Decide a gate: each decider in order until one gives approve, fix or deny. */
  async #decide(gate: GateSpec, scope: Scope, context: StepContext & { visit: number }): Promise<RecordedDecision> {
    const { record } = context;
    const request: GateRequest = {
      id: `${record.workflow}/${record.key}/${gate.name}/${context.visit}`,
      workflow: record.workflow,
      key: record.key,
      gate: gate.name,
      ...(context.stage ? { stage: context.stage } : {}),
      question: gate.question ? renderText(gate.question, scope) : `Decide gate "${gate.name}" of workflow "${record.workflow}" for ${record.key}.`,
      context: (render(gate.with ?? {}, scope) as Record<string, unknown>) ?? {},
      passed: [],
    };
    const verdicts: Verdict[] = ['approve', 'fix', 'deny'];
    for (const decider of gate.by) {
      let decision: GateDecision;
      if (decider === 'human') {
        record.status = 'waiting';
        record.updatedAt = new Date().toISOString();
        await this.store.save(record);
        await this.#log(record, 'ask', { gate: gate.name, id: request.id, question: request.question });
        try {
          decision = await this.#options.human!.ask({ ...request, verdicts }, context.signal);
        } finally {
          record.status = 'running';
        }
      } else if (decider.startsWith('handler:')) {
        const handler = this.#options.handlers.getGate(decider.slice('handler:'.length))!;
        const result = await handler(request, {});
        decision = typeof result === 'string' ? { verdict: result } : result;
      } else if (decider.startsWith('agent:')) {
        const reply = await this.#ask({ kind: 'agent', target: decider.slice('agent:'.length) }, gatePrompt(request), scope, context);
        decision = parseVerdict(reply.text);
      } else {
        const value = await this.#runStep({ kind: 'command', target: decider.slice('command:'.length), with: request.context }, scope, context);
        decision = typeof value === 'string' ? parseVerdict(value) : (value as GateDecision);
      }
      if (!['approve', 'fix', 'deny', 'ask'].includes(decision.verdict)) decision = { verdict: 'deny', reason: `${decider} gave no verdict` };
      await this.#log(record, 'decider', { gate: gate.name, by: decider, verdict: decision.verdict, ...(decision.reason ? { reason: decision.reason } : {}) });
      if (decision.verdict === 'ask') {
        request.passed.push(decider);
        continue;
      }
      return { ...decision, verdict: decision.verdict, by: decider, gate: gate.name, at: new Date().toISOString() };
    }
    return { verdict: 'deny', reason: `no decider of gate "${gate.name}" decided (${request.passed.join(', ')} passed it on)`, by: 'none', gate: gate.name, at: new Date().toISOString() };
  }
}

/** The message an agent decider is sent. */
export function gatePrompt(request: GateRequest): string {
  return [
    `You are deciding gate "${request.gate}" of workflow "${request.workflow}" for ${request.key}.`,
    '',
    request.question,
    '',
    'Context:',
    '```json',
    JSON.stringify(request.context, null, 2),
    '```',
    '',
    'Answer with a first line `VERDICT: approve`, `VERDICT: fix`, `VERDICT: deny` or `VERDICT: ask` (ask passes the decision to the next decider, a person),',
    'then `REASON: <one line>`, and for fix (or a conditional approve) `INSTRUCTIONS: <what to change>`.',
  ].join('\n');
}

/** Read `VERDICT: ...`, `REASON: ...` and `INSTRUCTIONS: ...` lines from a decider's text; anything unreadable passes the gate on. */
export function parseVerdict(text: string): GateDecision {
  const verdict = /VERDICT:\s*\**\s*(approve|fix|deny|ask)\b/i.exec(text)?.[1]?.toLowerCase() as GateDecision['verdict'] | undefined;
  const reason = /REASON:\s*(.+)/i.exec(text)?.[1]?.trim();
  const instructions = /INSTRUCTIONS:\s*([\s\S]+)/i.exec(text)?.[1]?.trim();
  if (!verdict) return { verdict: 'ask', reason: 'the decider gave no readable verdict' };
  return { verdict, ...(reason ? { reason } : {}), ...(instructions ? { instructions } : {}) };
}
