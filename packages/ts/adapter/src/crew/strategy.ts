import type { CrewCapability } from 'crewcompose';
import type { HarnessAdapter } from '../adapter.ts';
import type { UnsupportedIssue } from '../errors.ts';
import type { HandlerRegistry } from '../handlers.ts';
import type { HumanChannel } from '../human.ts';
import type { CrewContext } from './context.ts';
import type { CrewMember } from './runtime.ts';
import type { ResolvedCrew } from './types.ts';

/** What a pattern's run produced, before the crew's `outcome` turns it into the result. */
export interface PatternOutcome {
  status: 'ok' | 'no-decision';
  /** The lead's answer (orchestrator) or the last word. */
  answer?: string;
  /** The winning option (committee), or a pattern's verdict (review, human). */
  decision?: string;
  votes?: Record<string, string | null>;
  /** Results kept under distinct keys (parallel's branches, review's draft and critique). */
  outputs?: Record<string, string>;
  /** The last word's structured output, when the member that gave it declares one (agent/v1 §5.4). */
  output?: unknown;
}

/** A capability some members need, given how the crew configured the pattern. */
export interface CapabilityRequirement {
  capability: CrewCapability;
  members: string[];
  pointer: string;
  /** Finishes the sentence "member X lacks <capability>, which ...". */
  why: string;
}

export interface PatternCheck {
  requires: CapabilityRequirement[];
  issues: UnsupportedIssue[];
}

/** What the host gives a pattern's load-time check. */
export interface PatternCheckContext {
  /** Local members' harnesses, by member name. */
  adapters: ReadonlyMap<string, HarnessAdapter>;
  /** The crew's handlers, for patterns that name gate handlers. */
  handlers?: HandlerRegistry | undefined;
  /** The host's channel to a person, when it has one. */
  human?: HumanChannel | undefined;
}

/**
 * The strategy for one interaction pattern. A pattern ships a pattern/v1 manifest (the
 * schema of its block, the capabilities it requires) in a registry, and its strategy in a
 * pattern package (`@crewcompose/pattern-<id>`); the host registers or installs a strategy
 * for its id and major version. Strategies use only the crew context: member sessions,
 * envelopes, crew events and nested patterns, never a harness directly.
 */
export interface PatternStrategy {
  /** The pattern id, as in its manifest. */
  readonly id: string;
  /** The major version this strategy implements. */
  readonly major: number;
  /**
   * Load-time checks: capabilities the block calls for, and anything else that would fail
   * later. `crew` is a view whose `block` is this pattern's block, also when it is nested.
   */
  check?(crew: ResolvedCrew, members: readonly CrewMember[], context: PatternCheckContext): PatternCheck;
  run(context: CrewContext): Promise<PatternOutcome>;
}

/** The former name of {@link PatternStrategy}. */
export type PatternRunner = PatternStrategy;
