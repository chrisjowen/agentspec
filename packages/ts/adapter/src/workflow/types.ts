import type { Lock, PatternInfo } from 'crewcompose';
import type { MemberSpec } from '../crew/types.ts';
import type { GateDecision } from '../handlers.ts';
import type { LimitCap } from '../limits.ts';
import type { EnvironmentNeed, HandlerEntry, JsonSchema, ResolvedAgent, SecretNeed, SessionPolicy, WorkspaceSpec } from '../types.ts';
import type { Condition } from './template.ts';

/** What a step does. */
export type StepKind = 'command' | 'agent' | 'template' | 'workflow' | 'gate';

/** How a command's stdout becomes the step's value. */
export type CommandOutput = 'text' | 'lines' | 'json' | 'toon' | 'exit';

export interface RetrySpec {
  /** Further attempts after the first. */
  max: number;
  everyMs: number;
}

/** One argv entry (a template), or a group of entries added only when a condition holds. */
export type ArgSpec = string | { when: Condition; args: string[] };

/** A declared CLI command: one program and its arguments, never a shell string. */
export interface CommandSpec {
  name: string;
  description?: string;
  run: string;
  args: ArgSpec[];
  /** JSON Schemas of the values a step's `with:` or a tool call passes, read as `{{args.<name>}}`. */
  params: Record<string, JsonSchema>;
  cwd?: string;
  env: Record<string, string>;
  output: CommandOutput;
  okExit: number[];
  timeoutMs?: number;
  retry?: RetrySpec;
  idempotency?: string;
}

/** One step: what it does (`kind:target`) and with what. Strings are templates. */
export interface StepSpec {
  kind: StepKind;
  target: string;
  with?: Record<string, unknown>;
  prompt?: string;
  cwd?: string;
  key?: string;
  as?: string;
  when?: Condition;
}

export interface RouteSpec {
  when?: Condition;
  goto?: string;
  gate?: string;
  fail?: string;
  end?: true;
  max?: number;
}

export interface UntilSpec {
  step: StepSpec;
  when: Condition;
  everyMs: number;
  timeoutMs?: number;
}

export interface StageSpec extends StepSpec {
  id: string;
  description?: string;
  until?: UntilSpec;
  retry?: RetrySpec;
  timeoutMs?: number;
  on: RouteSpec[];
}

export type Verdict = 'approve' | 'fix' | 'deny';

export interface GateSpec {
  name: string;
  description?: string;
  /** `human`, `handler:<name>`, `agent:<member>` or `command:<name>`, in order. */
  by: string[];
  question?: string;
  with?: Record<string, unknown>;
  then?: StepSpec;
  on: Partial<Record<Verdict, RouteSpec>>;
}

export interface WorkflowSpec {
  name: string;
  description?: string;
  input?: JsonSchema;
  key?: string;
  timeoutMs?: number;
  stages: StageSpec[];
  gates: Record<string, GateSpec>;
  finally: StepSpec[];
  output?: unknown;
}

export interface TriggerSpec {
  id: string;
  on: 'schedule' | 'message';
  description?: string;
  everyMs?: number;
  /** schedule: fire once when the crew starts. */
  immediately: boolean;
  /** message: sender globs; every sender when absent. */
  from?: string[];
  /** The workflow it starts; without one it wakes the crew's pattern. */
  start?: string;
  input?: Record<string, unknown>;
}

/** A dynamic member: an agent file instantiated once per key. */
export interface TemplateSpec {
  name: string;
  ref: string;
  agent: ResolvedAgent;
  description: string;
  max?: number;
  isolation: 'none' | 'process' | 'worktree';
  params: Record<string, unknown>;
  promptAppend?: string;
  /** `overrides.limits`: tighter caps for each instance's session. */
  limits?: Partial<Record<LimitCap, number>>;
  /** Narrows the instance's workspace (crew/v2 §4); intersected with the agent's own. */
  workspace?: WorkspaceSpec;
  commands: string[];
}

export interface WorkflowLimits {
  maxInFlight?: number;
  maxStageRuns: number;
  timeoutMs?: number;
  budgetUsd?: number;
}

/** A crew/v2 file after validation and resolution: its pattern read, every member and template agent loaded and held to its lock. */
export interface ResolvedCrewV2 {
  path?: string;
  name: string;
  version?: string;
  description?: string;
  pattern: PatternInfo;
  /** The pattern's block (`undefined` when the crew has none). */
  block: unknown;
  params: Record<string, JsonSchema>;
  members: MemberSpec[];
  /** The commands each member may call as tools, by member name. */
  memberCommands: Record<string, string[]>;
  templates: TemplateSpec[];
  triggers: TriggerSpec[];
  commands: Record<string, CommandSpec>;
  workflows: Record<string, WorkflowSpec>;
  durable: boolean;
  /** The crew's `session:` block: whether its agents' sessions must be kept in a durable store. */
  session?: SessionPolicy;
  limits: WorkflowLimits;
  hooks: Record<string, HandlerEntry[]>;
  guards: Record<string, HandlerEntry[]>;
  events: string[];
  /** True when the crew file declares its secrets (agent/v1 §10.1). */
  secretsDeclared: boolean;
  /** The secrets and environment values the crew file itself uses (crew/v2 §14). */
  secrets: Record<string, SecretNeed>;
  environment: Record<string, EnvironmentNeed>;
  lock?: Lock;
}

/** A gate's decision as the workflow records it. */
export interface RecordedDecision extends GateDecision {
  verdict: Verdict;
  /** The decider that decided: `human`, `handler:<name>`, ... */
  by: string;
  gate: string;
  at: string;
}

export type InstanceStatus = 'running' | 'waiting' | 'done' | 'failed';

/** Where an instance is: about to run a stage, deciding a gate, or ending. */
export type Cursor =
  | { phase: 'stage'; stage: number }
  /** `decided`: the gate's verdict is recorded (`gates[gate]`) and checkpointed; only `then` and routing remain. */
  | { phase: 'gate'; gate: string; stage: number; visit: number; decided?: boolean }
  | { phase: 'end'; status: 'done' | 'failed'; error?: string };

/** One workflow instance, as the state store keeps it: everything needed to resume it. */
export interface InstanceRecord {
  workflow: string;
  key: string;
  status: InstanceStatus;
  input: unknown;
  trigger?: unknown;
  /** Values bound with `as`. */
  bindings: Record<string, unknown>;
  /** The latest decision of each gate. */
  gates: Record<string, RecordedDecision>;
  cursor: Cursor;
  /** Stage runs so far, for `limits.max_stage_runs`. */
  runs: number;
  /** Times each route was taken, for `max`, by `<stage or gate>#<route>`. */
  routes: Record<string, number>;
  /** Times each gate was raised. */
  visits: Record<string, number>;
  /** Values of commands that succeeded, by idempotency key. */
  done: Record<string, unknown>;
  /** A gate's `then` value, once it has run for that visit, by `<gate>#<visit>`. Kept apart from `done` so it can never collide with a user `idempotency` key. */
  thenDone: Record<string, unknown>;
  /** Spend reported by this instance's agent steps. */
  costUsd: number;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  error?: string;
  output?: unknown;
  /** For a nested instance: the parent's workflow and key. */
  parent?: { workflow: string; key: string };
}

/** One entry of an instance's event log. */
export interface WorkflowEvent {
  at: string;
  type: string;
  [field: string]: unknown;
}
