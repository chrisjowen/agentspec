import { blockOf, parseChoice, type CapabilityRequirement, type PatternStrategy, type ResolvedCrew, type UnsupportedIssue } from '@crewcompose/adapter';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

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
export const parseVote = parseChoice;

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
export const committee: PatternStrategy = {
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

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = committee;
