import type { CrewCapability } from 'agentspec';
import type { BoundTool, HarnessAdapter, SubAgentPlan } from '../adapter.ts';
import type { UnsupportedIssue } from '../errors.ts';
import type { CrewContext, CrewMember } from './runtime.ts';
import type { ResolvedCrew } from './types.ts';

/** What a pattern's run produced, before the crew's `outcome` turns it into the result. */
export interface PatternOutcome {
  status: 'ok' | 'no-decision';
  /** The lead's answer (orchestrator) or the last word. */
  answer?: string;
  /** The winning option (committee). */
  decision?: string;
  votes?: Record<string, string | null>;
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

/**
 * The strategy for one interaction pattern. A pattern ships a pattern/v1 manifest (the
 * schema of its block, the capabilities it requires) in a registry; the host registers a
 * runner for its id and major version. Runners use only the crew context: member
 * sessions, envelopes and crew events, never a harness directly.
 */
export interface PatternRunner {
  /** The pattern id, as in its manifest. */
  readonly id: string;
  /** The major version this runner implements. */
  readonly major: number;
  /** Load-time checks: capabilities the block calls for, and anything else that would fail later. */
  check?(crew: ResolvedCrew, members: readonly CrewMember[], context: { adapters: ReadonlyMap<string, HarnessAdapter> }): PatternCheck;
  run(context: CrewContext): Promise<PatternOutcome>;
}

/** The pattern runners a host provides, by id and major version. */
export class PatternRegistry {
  readonly #runners = new Map<string, PatternRunner>();

  register(runner: PatternRunner): this {
    this.#runners.set(`${runner.id}@${runner.major}`, runner);
    return this;
  }

  get(id: string, major: number): PatternRunner | undefined {
    return this.#runners.get(`${id}@${major}`);
  }
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const blockOf = (crew: ResolvedCrew): Json => (isObject(crew.block) ? crew.block : {});

// ---------------------------------------------------------------- orchestrator@1

interface OrchestratorBlock {
  lead: string;
  delegates: string[];
  mode: 'auto' | 'native' | 'coordinated';
  maxDelegations?: number;
}

function orchestratorBlock(crew: ResolvedCrew): OrchestratorBlock {
  const block = blockOf(crew);
  const lead = String(block.lead);
  const out: OrchestratorBlock = {
    lead,
    delegates: Array.isArray(block.delegates) ? block.delegates.map(String) : crew.members.map((m) => m.name).filter((m) => m !== lead),
    mode: (block.mode as OrchestratorBlock['mode'] | undefined) ?? 'auto',
  };
  if (typeof block.max_delegations === 'number') out.maxDelegations = block.max_delegations;
  return out;
}

/** Why a local delegate cannot be a native sub-agent of the lead, or undefined when it can. */
export function nativeBlocker(crew: ResolvedCrew, lead: string, delegate: string, adapters: ReadonlyMap<string, HarnessAdapter>): string | undefined {
  const leadAdapter = adapters.get(lead);
  const adapter = adapters.get(delegate);
  const spec = crew.members.find((m) => m.name === delegate);
  if (!leadAdapter || !adapter || spec?.kind !== 'local') return 'it is a remote member';
  if (!leadAdapter.crew.native_subagents) return `the lead's harness (${leadAdapter.id}) has no native sub-agents`;
  if (adapter !== leadAdapter) return `it runs on a different harness (${adapter.id}) from the lead (${leadAdapter.id})`;
  if (spec.agent.mcp.length > 0) return 'it uses MCP servers, which native sub-agents do not carry';
  if (spec.agent.skills.length > 0) return 'it uses skills, which native sub-agents do not carry';
  return undefined;
}

/**
 * orchestrator@1: the lead plans and delegates. Local delegates the lead's harness can
 * run natively become its sub-agents (mode auto or native); every other delegate,
 * remote ones included, is a tool that sends a message through the coordinator.
 */
export const orchestrator: PatternRunner = {
  id: 'orchestrator',
  major: 1,

  check(crew, members, { adapters }) {
    const block = orchestratorBlock(crew);
    const issues: UnsupportedIssue[] = [];
    const lead = members.find((m) => m.name === block.lead);
    if (lead?.kind === 'remote') issues.push({ part: 'crew.orchestrator', pointer: '/orchestrator/lead', message: `the lead "${block.lead}" must be a local member: it is given the delegate tools` });
    if (block.delegates.includes(block.lead)) issues.push({ part: 'crew.orchestrator', pointer: '/orchestrator/delegates', message: 'the lead cannot delegate to itself' });
    if (block.mode === 'native') {
      for (const name of block.delegates) {
        if (members.find((m) => m.name === name)?.kind !== 'local') continue;
        const blocker = nativeBlocker(crew, block.lead, name, adapters);
        if (blocker) issues.push({ part: 'crew.native_subagents', pointer: '/orchestrator/mode', message: `mode native, but delegate "${name}" cannot be a native sub-agent: ${blocker}` });
      }
    }
    return { requires: [], issues };
  },

  async run(context) {
    const block = orchestratorBlock(context.crew);
    const adapters = new Map(context.members.flatMap((m) => {
      const adapter = context.harness(m.name);
      return adapter ? [[m.name, adapter] as const] : [];
    }));
    let delegations = 0;
    const budget = () => {
      if (block.maxDelegations !== undefined && delegations >= block.maxDelegations) return `the lead's delegation limit (${block.maxDelegations}) is reached`;
      delegations++;
      return undefined;
    };
    const tools: BoundTool[] = [];
    const subagents: SubAgentPlan[] = [];
    for (const name of block.delegates) {
      const native = block.mode !== 'coordinated' && nativeBlocker(context.crew, block.lead, name, adapters) === undefined;
      if (native) subagents.push(context.nativeSubagent(block.lead, name, budget));
      else tools.push(context.delegateTool(block.lead, name, budget));
    }
    await context.start(block.lead, { tools, subagents });
    const reply = await context.send({ from: 'user', to: block.lead, content: context.input });
    return { status: 'ok', answer: reply.status === 'ok' ? reply.text : `[${block.lead}: ${reply.reason}]` };
  },
};

// ---------------------------------------------------------------- committee@1

interface CommitteeBlock {
  rounds: number;
  visibility: 'open' | 'blind-until-reveal';
  voters: string[];
  chair?: string;
  vote?: { method: 'majority' | 'plurality' | 'unanimous'; options: string[] };
  tieBreak: 'chair' | 'none';
  parallel: boolean;
}

function committeeBlock(crew: ResolvedCrew): CommitteeBlock {
  const block = blockOf(crew);
  const chair = crew.members.find((m) => m.role === 'chair')?.name;
  const out: CommitteeBlock = {
    rounds: typeof block.rounds === 'number' ? block.rounds : 1,
    visibility: (block.visibility as CommitteeBlock['visibility'] | undefined) ?? 'open',
    voters: Array.isArray(block.voters) ? block.voters.map(String) : crew.members.map((m) => m.name).filter((m) => m !== chair),
    tieBreak: (block.tie_break as CommitteeBlock['tieBreak'] | undefined) ?? 'none',
    parallel: block.parallel === true,
  };
  if (chair !== undefined) out.chair = chair;
  if (isObject(block.vote) && Array.isArray(block.vote.options)) {
    out.vote = { method: (block.vote.method as 'majority' | 'plurality' | 'unanimous' | undefined) ?? 'majority', options: block.vote.options.map(String) };
  }
  return out;
}

/** The first vote option named as a whole word in a reply, looking at its first line first. */
export function parseVote(text: string, options: readonly string[]): string | undefined {
  const find = (line: string) => {
    let best: { option: string; at: number } | undefined;
    for (const option of options) {
      const match = new RegExp(`(?:^|[^a-z0-9_-])${option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9_-])`, 'i').exec(line);
      if (match && (!best || match.index < best.at)) best = { option, at: match.index };
    }
    return best?.option;
  };
  return find(text.split('\n')[0] ?? '') ?? find(text);
}

/** Tally votes by method: the winning option, or the options tied for the lead when nothing wins. */
export function tally(votes: Record<string, string | null>, method: 'majority' | 'plurality' | 'unanimous', options: readonly string[]): { winner?: string; leading: string[] } {
  const cast = Object.values(votes);
  const counts = new Map(options.map((o) => [o, cast.filter((v) => v === o).length]));
  const top = Math.max(0, ...counts.values());
  const leading = options.filter((o) => top > 0 && counts.get(o) === top);
  if (method === 'unanimous') return cast.length > 0 && leading.length === 1 && top === cast.length ? { winner: leading[0]!, leading } : { leading };
  if (method === 'majority') return leading.length === 1 && top > cast.length / 2 ? { winner: leading[0]!, leading } : { leading };
  return leading.length === 1 ? { winner: leading[0]!, leading } : { leading };
}

/**
 * committee@1: every round the coordinator asks each voter for a position (in turn, or
 * all at once with `parallel`), showing what the visibility rules allow. Then the voters
 * vote, the method decides, and the chair breaks a tie when the crew says so.
 */
export const committee: PatternRunner = {
  id: 'committee',
  major: 1,

  check(crew) {
    const block = committeeBlock(crew);
    const issues: UnsupportedIssue[] = [];
    const chairs = crew.members.filter((m) => m.role === 'chair');
    if (chairs.length > 1) issues.push({ part: 'crew.committee', pointer: '/members', message: `a committee has at most one member with role chair (found ${chairs.map((c) => c.name).join(', ')})` });
    if (block.tieBreak === 'chair' && chairs.length === 0) issues.push({ part: 'crew.committee', pointer: '/committee/tie_break', message: 'tie_break: chair needs a member with role chair' });
    if (crew.outcome.by === 'vote' && !block.vote) issues.push({ part: 'crew.committee', pointer: '/outcome/by', message: 'outcome by vote needs committee.vote' });
    if (crew.limits.maxRounds !== undefined && block.rounds > crew.limits.maxRounds) {
      issues.push({ part: 'crew.limits', pointer: '/committee/rounds', message: `${block.rounds} rounds exceed limits.max_rounds (${crew.limits.maxRounds})` });
    }
    const requires: CapabilityRequirement[] = block.parallel
      ? [{ capability: 'parallel_sessions', members: block.voters, pointer: '/committee/parallel', why: 'committee.parallel needs to ask the voters at the same time' }]
      : [];
    return { requires, issues };
  },

  async run(context) {
    const block = committeeBlock(context.crew);
    const positions: { member: string; round: number; text: string }[] = [];
    const shown = (member: string, round: number) => {
      const visibility = context.member(member).spec.overrides.visibility;
      return positions.filter((p) => {
        if (visibility === 'none') return false;
        if (visibility === 'own' && p.member !== member) return false;
        return p.round < round || (block.visibility === 'open' && p.round === round);
      });
    };
    const listing = (items: { member: string; round: number; text: string }[]) =>
      items.length === 0 ? '' : `\n\nWhat the committee has said so far:\n${items.map((p) => `- ${p.member} (round ${p.round}): ${p.text}`).join('\n')}`;

    const ask = async (member: string, round: number) => {
      const content = `${context.input}\n\nThis is round ${round} of ${block.rounds} of a committee discussion. Give your position on the question above in a few sentences.${listing(shown(member, round))}`;
      const reply = await context.send({ from: 'coordinator', to: member, content, round });
      if (reply.status === 'ok') positions.push({ member, round, text: reply.text });
    };

    for (let round = 1; round <= block.rounds; round++) {
      if (block.parallel) await Promise.all(block.voters.map((member) => ask(member, round)));
      else for (const member of block.voters) await ask(member, round);
      const end = await context.emit('on_round_end', { round, positions: positions.filter((p) => p.round === round) });
      if (end.verdict === 'deny') break;
    }

    if (!block.vote) return { status: 'ok', answer: positions.at(-1)?.text ?? '' };
    const { options, method } = block.vote;
    const before = await context.emit('before_vote', { options, method });
    if (before.verdict === 'deny') return { status: 'no-decision' };

    const votes: Record<string, string | null> = {};
    const cast = async (member: string) => {
      const content = `${context.input}\n\nThe discussion is over. Vote on the question above with exactly one of: ${options.join(', ')}. Put your vote alone on the first line, then one sentence on why.${listing(shown(member, block.rounds + 1))}`;
      const reply = await context.send({ from: 'coordinator', to: member, content, visibility: 'private' });
      votes[member] = reply.status === 'ok' ? (parseVote(reply.text, options) ?? null) : null;
    };
    if (block.parallel) await Promise.all(block.voters.map(cast));
    else for (const member of block.voters) await cast(member);
    // Votes in voter order, however they arrived.
    const ordered = Object.fromEntries(block.voters.map((v) => [v, votes[v] ?? null]));

    const { winner, leading } = tally(ordered, method, options);
    if (winner) return { status: 'ok', decision: winner, votes: ordered };
    if (block.tieBreak === 'chair' && block.chair && leading.length > 0) {
      const summary = Object.entries(ordered).map(([m, v]) => `- ${m}: ${v ?? 'abstained'}`).join('\n');
      const content = `${context.input}\n\nThe committee's vote decided nothing (${method}). As chair, decide: answer with exactly one of: ${leading.join(', ')} on the first line, then one sentence on why.\n\nVotes:\n${summary}${listing(positions)}`;
      const reply = await context.send({ from: 'coordinator', to: block.chair, content, visibility: 'private' });
      const decision = reply.status === 'ok' ? parseVote(reply.text, leading) : undefined;
      if (decision) return { status: 'ok', decision, votes: ordered };
    }
    return { status: 'no-decision', votes: ordered };
  },
};

/** The standard patterns: orchestrator@1 and committee@1. */
export function standardPatterns(): PatternRegistry {
  return new PatternRegistry().register(orchestrator).register(committee);
}
