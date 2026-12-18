import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { BoundTool } from '../adapter.ts';
import { BindingError, SessionDeniedError, type UnsupportedIssue } from '../errors.ts';
import type { HandlerRegistry } from '../handlers.ts';
import { globMatch, Policy, type PolicyObserver, type Subject } from '../policy.ts';
import { envSecrets, type Agent } from '../runtime.ts';
import { SecretsMissingError } from '../preflight.ts';
import { textTool } from '../tools.ts';
import { bindAgent, Slots, type LiveSession } from './agents.ts';
import { instanceMissing, needsFor } from './preflight.ts';
import { runCommand, type CommandResult } from './command.ts';
import { decideGate } from './gates.ts';
import type { AgentContext, CrewActivity, CrewMessage, CrewPatternRunner, PatternContext, WorkflowCrewOptions } from './options.ts';
import { InstanceTimeout, instanceScope, runPipeline, summarise, type PipelineHost, type StepContext } from './pipeline.ts';
import type { StateStore } from './state.ts';
import { render, renderText, stringify, type Scope } from './template.ts';
import type { InstanceRecord, ResolvedCrewV2, StepSpec, TriggerSpec, WorkflowEvent } from './types.ts';

export type { HumanChannel, HumanRequest } from '../human.ts';
export { createWorkflowCrew } from './create.ts';
export { decideGate, gatePrompt, parseVerdict, type GateHost } from './gates.ts';
export type { AgentContext, CrewActivity, CrewMessage, CrewPatternRunner, PatternContext, WorkflowCrewOptions, WorkflowPatternStrategy } from './options.ts';

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);

/** A bound crew/v2 crew. `start` it to run its triggers, or drive it with `run`, `wake` and `deliver`. */
export class WorkflowCrew {
  readonly definition: ResolvedCrewV2;
  readonly store: StateStore;
  /** What the operator should know: every local member's and template's own `best_effort` workspace gaps, and its override's (agent/v1 §6.6). */
  readonly notices: readonly UnsupportedIssue[];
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
    crewObserve: PolicyObserver | undefined = options.observe,
    notices: readonly UnsupportedIssue[] = [],
  ) {
    this.definition = definition;
    this.notices = notices;
    this.#options = options;
    this.store = store;
    this.#runner = runner;
    this.#agents = agents;
    this.#params = options.params ?? {};
    this.#policy = new Policy(definition, { id: randomUUID(), agent: definition.name, params: this.#params }, {
      handlers: options.handlers,
      approve: options.approve,
      onHookError: options.onHookError,
      observe: crewObserve,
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
    // Pre-flight (crew/v2 §14): every secret its commands use, before the first stage and before on_workflow_start.
    const missing = instanceMissing(this.definition, spec, needsFor(this.#options));
    const start = missing.length > 0 ? undefined : await this.#policy.evaluate('on_workflow_start', { workflow, key, input }, { workflow });
    if (!start || start.verdict === 'deny') {
      record.status = 'failed';
      record.error = start ? `on_workflow_start refused it: ${start.reason ?? 'denied'}` : new SecretsMissingError(`${this.definition.name} workflow ${workflow}`, missing).message;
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
      decide: (gate, scope, context) =>
        decideGate(gate, scope, context, {
          store: this.store,
          human: this.#options.human,
          handlers: this.#options.handlers,
          log: (record, type, fields) => this.#log(record, type, fields),
          ask: (step, prompt, stepScope, stepContext) => this.#ask(step, prompt, stepScope, stepContext),
          runStep: (step, stepScope, stepContext) => this.#runStep(step, stepScope, stepContext),
        }),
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
      const result = await (this.#options.runCommand ?? runCommand)(command, {
        scope,
        args: (render(step.with ?? {}, scope) as Record<string, unknown>) ?? {},
        baseDir: this.#baseDir(),
        policy: this.#policy,
        subject: {},
        secrets: this.#options.secrets ?? envSecrets,
        environment: { resolve: needsFor(this.#options).environment, declared: this.definition.environment },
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
          result = await (this.#options.runCommand ?? runCommand)(command, {
            scope,
            args,
            cwd: step.cwd !== undefined ? renderText(step.cwd, scope) : undefined,
            baseDir: this.#baseDir(),
            policy: this.#policy,
            subject,
            secrets: this.#options.secrets ?? envSecrets,
            environment: { resolve: needsFor(this.#options).environment, declared: this.definition.environment },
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
  async #ask(step: StepSpec, prompt: string, scope: Scope, context: StepContext): Promise<{ text: string; output?: unknown; cost_usd?: number }> {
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
    // A member that declares an output (agent/v1 §5.2) answers with a validated value: `when:` and templates read its fields.
    return { text: turn.text, ...(turn.output !== undefined ? { output: turn.output } : {}), ...(turn.costUsd !== undefined ? { cost_usd: turn.costUsd } : {}) };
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
      const limits = member?.kind === 'local' ? member.overrides.limits : template?.limits;
      const narrow = member?.kind === 'local' ? member.overrides.workspace : template?.workspace;
      const root = cwd !== undefined ? resolve(this.#baseDir(), cwd) : (this.#options.workspaceRoot ?? this.#baseDir());
      const within = spec.workspace || narrow ? root : undefined;
      const session = await agent.startSession({
        ...(limits !== undefined ? { limits } : {}),
        params: (member?.kind === 'local' ? member.params : template?.params) ?? {},
        parent: { id: this.#policy.session.id },
        ...(promptAppend !== undefined ? { promptAppend } : {}),
        tools: commands.map((command) => this.#commandTool(command, record, within)),
        workspace: { root, boundaries: narrow ? [narrow] : [], cwd: narrow?.cwd },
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
  #commandTool(name: string, record: InstanceRecord, within: string | undefined): BoundTool {
    const command = this.definition.commands[name]!;
    return textTool({
      name,
      description: command.description ?? `Runs ${command.run} ${command.args.filter((a) => typeof a === 'string').join(' ')}`,
      parameters: { type: 'object', properties: command.params, required: Object.keys(command.params), additionalProperties: false },
      kind: 'function',
      invoke: async (args, signal) => {
        const result = await (this.#options.runCommand ?? runCommand)(command, {
          scope: instanceScope(record, this.#params),
          args,
          baseDir: this.#baseDir(),
          policy: this.#policy,
          subject: { workflow: record.workflow },
          secrets: this.#options.secrets ?? envSecrets,
          environment: { resolve: needsFor(this.#options).environment, declared: this.definition.environment },
          within,
          data: { key: record.key, gates: record.gates, tool: true },
          env: this.#options.env,
          signal,
        });
        await this.#log(record, 'command', { command: name, argv: result.argv, exit: result.exit, ms: result.durationMs, tool: true });
        return stringify(result.value);
      },
    });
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
}
