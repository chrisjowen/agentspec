import type { Lock, RegistryResolver } from 'crewcompose';
import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import type { ExtensionApplier } from '../extensions.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import type { Instrumentation } from '../instrumentation.ts';
import type { Approver, HookFailure, PolicyObserver } from '../policy.ts';
import type { EnvironmentResolver } from '../preflight.ts';
import type { SecretResolver } from '../runtime.ts';
import type { SessionStore } from '../sessions/types.ts';
import type { ResolvedAgent } from '../types.ts';
import type { StateStore } from './state.ts';
import type { Scope } from './template.ts';
import type { CommandResult, CommandRunOptions } from './command.ts';
import type { CommandSpec, InstanceRecord, ResolvedCrewV2, StepSpec, WorkflowEvent } from './types.ts';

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
  /** Stand-ins for the agents' tools by name (eval doubles); see AgentOptions.doubles. */
  doubles?: Record<string, ToolImplementation> | undefined;
  /** Decides guard `ask` verdicts (for example a `before_command` guard that asks). */
  approve?: Approver | undefined;
  /** Reaches a person for `human` gate deciders. Required when any gate names `human`. */
  human?: HumanChannel | undefined;
  /** Fills `${secret:NAME}` placeholders. Defaults to environment variables. */
  secrets?: SecretResolver | undefined;
  /** Supplies declared environment values (`${env:NAME}`). Defaults to environment variables, then the declared default. */
  environment?: EnvironmentResolver | undefined;
  /** The workspace root for members and templates whose step gives no `cwd`. Default the crew file's directory. */
  workspaceRoot?: string | undefined;
  /** Values for the crew's `params`. */
  params?: Record<string, unknown> | undefined;
  /** Where instances are kept. Default in memory; a crew with `state.durable: true` needs a durable store. */
  store?: StateStore | undefined;
  /** Where agents' sessions are kept. A crew with `session.durable: true` needs a durable store. Default: each agent's own memory store. */
  sessions?: SessionStore | undefined;
  /** Where commands' relative working directories resolve from. Default the crew file's directory. */
  baseDir?: string | undefined;
  /** The environment commands start from. Default the runtime's own. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Runs a command in place of starting its program (eval doubles). Default: run the program. */
  runCommand?: ((command: CommandSpec, options: CommandRunOptions) => Promise<CommandResult>) | undefined;
  extensions?: Record<string, ExtensionApplier> | undefined;
  ignoreExtensions?: string[] | undefined;
  onHookError?: ((failure: HookFailure) => void) | undefined;
  /** Sees every event the crew and its agents evaluate. */
  observe?: PolicyObserver | undefined;
  /** Telemetry and run tracking for the crew and its agents (see AgentOptions.instrumentation). */
  instrumentation?: Instrumentation[] | false | undefined;
  /** Sees every entry written to an instance's event log, and the crew's own activity. */
  onEvent?: ((event: CrewActivity) => void) | undefined;
  /** Crew pattern runners, by `<id>@<major>`. Default: the installed pattern packages (`@crewcompose/pattern-<id>`, its `workflowPattern` export). */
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

/** A crew/v2 crew pattern as a pattern package provides it (its `workflowPattern` export). */
export interface WorkflowPatternStrategy {
  readonly id: string;
  readonly major: number;
  run: CrewPatternRunner;
}
