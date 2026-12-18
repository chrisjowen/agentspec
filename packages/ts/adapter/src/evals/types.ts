import type { RegistryResolver } from 'crewcompose';
import type { HarnessAdapter, ToolImplementation } from '../adapter.ts';
import type { ScriptedModel, ScriptStep } from '../conformance/scripted.ts';
import type { PatternRegistry } from '../crew/registry.ts';
import type { ExtensionApplier } from '../extensions.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { RemoteOptions } from '../remote.ts';
import type { SecretResolver } from '../runtime.ts';
import type { CrewPatternRunner } from '../workflow/options.ts';
import type { Condition } from '../workflow/template.ts';

/** One double (EVALS_SPEC.md §3): exactly one of `returns`, `fails` and `live`. */
export interface DoubleEntry {
  when?: Condition;
  returns?: unknown;
  fails?: string;
  live?: true;
}

/** A double, or doubles tried in order. */
export type Double = DoubleEntry | DoubleEntry[];

/** A person's answer, for a guard's `ask` or a crew/v2 `human` gate. */
export type HumanAnswer = 'approve' | 'deny' | 'fix' | { verdict: 'approve' | 'deny' | 'fix'; reason?: string; instructions?: string; data?: Record<string, unknown> };

export interface Fixtures {
  tools?: Record<string, Double>;
  mcp?: Record<string, Record<string, Double>>;
  members?: Record<string, Double>;
  commands?: Record<string, Double>;
  human?: HumanAnswer[];
  secrets?: Record<string, string>;
}

export interface CaseLimits {
  max_turns?: number;
  max_tool_calls?: number;
  max_cost_usd?: number;
  max_tokens?: number;
}

/** An expectation as written: a mapping with one key. */
export type Expectation = Record<string, unknown>;

/** A case with its suite's defaults and fixtures applied. */
export interface EvalCase {
  /** The `evals` reference the case came from, as written. */
  suite: string;
  id: string;
  description?: string;
  /** The user turns (agent/v1), the run's input (crew/v1) or the instance's input (crew/v2). */
  input: unknown;
  workflow?: string;
  params: Record<string, unknown>;
  fixtures: Fixtures;
  script: ScriptStep[];
  repeat: number;
  passRate: number;
  model?: { prefer?: string[]; reasoning?: 'low' | 'medium' | 'high' | 'xhigh' };
  limits?: CaseLimits;
  expect: Expectation[];
}

/** What a run of agents needs from its host: the harness, the handlers, and the real tools `live` doubles reach. */
export interface EvalHost {
  /** The harness, or one built around a fresh scripted model for each attempt (it then answers from the case's `script`). */
  adapter: HarnessAdapter | ((model: ScriptedModel) => HarnessAdapter);
  /** Hook, guard, gate and judge handlers. */
  handlers?: HandlerRegistry | undefined;
  /** Real tool implementations, used only by `live: true` doubles. */
  tools?: Record<string, ToolImplementation> | undefined;
  /** Secrets the fixtures do not stand in for. */
  secrets?: SecretResolver | undefined;
  extensions?: Record<string, ExtensionApplier> | undefined;
  ignoreExtensions?: string[] | undefined;
  /** crew/v1 pattern strategies (default: the installed pattern packages). */
  patterns?: PatternRegistry | undefined;
  /** crew/v2 crew pattern runners (default: the installed pattern packages). */
  workflowPatterns?: Record<string, CrewPatternRunner> | undefined;
  remote?: RemoteOptions | undefined;
  registry?: RegistryResolver | undefined;
  /** How long a `judge` expectation waits for its handler before failing it (EVALS_SPEC.md §6.4; default 60000ms). */
  judgeTimeoutMs?: number | undefined;
}

/** One tool call as the guards saw it. */
export interface ToolCallRecord {
  name: string;
  mcp?: string;
  /** The agent (member) that made it. */
  agent: string;
  args: Record<string, unknown>;
  verdict: 'allow' | 'deny';
  result?: string;
  is_error: boolean;
}

export interface Usage {
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
}

/** What one attempt produced, before its expectations are checked. */
export interface AttemptOutcome {
  /** The result object (EVALS_SPEC.md §6.1). */
  result: Record<string, unknown>;
  /** EVALS_SPEC.md §6.2. */
  transcript: Record<string, unknown>[];
  toolCalls: ToolCallRecord[];
  usage: Usage;
  turns: number;
  model: { requested?: string[]; used?: string };
  /** A limit of the subject's stopped the run. */
  limitStopped: boolean;
  error?: string;
}

/** The result of checking one expectation. */
export interface ExpectationResult {
  index: number;
  kind: string;
  passed: boolean;
  message?: string;
  score?: number;
  label?: string;
  reason?: string;
  children?: ExpectationResult[];
}

export interface AttemptReport {
  attempt: number;
  passed: boolean;
  error?: string;
  duration_ms: number;
  model: { requested?: string[]; used?: string };
  usage: Usage;
  limits?: { within: boolean; exceeded: string[] };
  expectations: ExpectationResult[];
  result: Record<string, unknown>;
  transcript: Record<string, unknown>[];
}

export interface CaseReport {
  suite: string;
  id: string;
  description?: string;
  passed: boolean;
  pass_rate: number;
  observed_rate: number;
  attempts: AttemptReport[];
}

/** An eval-report/v1 document (EVALS_SPEC.md §7). */
export interface EvalReport {
  spec: 'eval-report/v1';
  subject: { spec: 'agent/v1' | 'crew/v1' | 'crew/v2'; name: string; version?: string; path: string; integrity: string; lock?: string };
  adapter: string;
  started_at: string;
  duration_ms: number;
  summary: { cases: number; passed: number; failed: number; attempts: number; cost_usd: number; input_tokens: number; output_tokens: number };
  cases: CaseReport[];
}
