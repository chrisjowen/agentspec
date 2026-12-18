import { blockOf, unitMembers, unitOf, type CapabilityRequirement, type PatternOutcome, type PatternStrategy, type ResolvedCrew, type UnsupportedIssue } from '@crewcompose/adapter';

interface Branch {
  key: string;
  run: unknown;
  task?: string;
}

interface ParallelBlock {
  branches: Branch[];
  gather: { member: string } | { reducer: 'concat' | 'json' };
}

function parallelBlock(crew: ResolvedCrew): ParallelBlock {
  const block = blockOf(crew);
  const branches = (Array.isArray(block.branches) ? block.branches : []).map((b: Record<string, unknown>) => ({
    key: String(b.key),
    run: b.run,
    ...(typeof b.task === 'string' ? { task: b.task } : {}),
  }));
  const gather = (block.gather ?? {}) as Record<string, unknown>;
  return {
    branches,
    gather: typeof gather.member === 'string' ? { member: gather.member } : { reducer: gather.reducer === 'json' ? 'json' : 'concat' },
  };
}

/** Gather the branches' results with a reducer: each under a heading with its key, or a JSON object of key to result. */
export function reduce(outputs: Record<string, string>, reducer: 'concat' | 'json'): string {
  if (reducer === 'json') return JSON.stringify(outputs, null, 2);
  return Object.entries(outputs)
    .map(([key, text]) => `## ${key}\n\n${text}`)
    .join('\n\n');
}

/**
 * parallel@1: every branch runs on the input at the same time (a member is sent it; a nested
 * pattern runs on it in its own scope), each result is kept under the branch's key, and a
 * member or a reducer gathers them.
 */
export const parallel: PatternStrategy = {
  id: 'parallel',
  major: 1,

  check(crew) {
    const block = parallelBlock(crew);
    const issues: UnsupportedIssue[] = [];
    const keys = new Set<string>();
    const asked = new Set<string>();
    block.branches.forEach((branch, i) => {
      if (keys.has(branch.key)) issues.push({ part: 'crew.parallel', pointer: `/parallel/branches/${i}/key`, message: `two branches keep their result under "${branch.key}"; every branch needs its own key` });
      keys.add(branch.key);
      const unit = unitOf(branch.run);
      if (unit && 'member' in unit) {
        if (asked.has(unit.member)) issues.push({ part: 'crew.parallel', pointer: `/parallel/branches/${i}/run`, message: `member "${unit.member}" runs two branches; a member answers one message at a time` });
        asked.add(unit.member);
      }
    });
    const members = [...new Set(block.branches.flatMap((b) => unitMembers(crew, b.run)))];
    const requires: CapabilityRequirement[] = [{ capability: 'parallel_sessions', members, pointer: '/parallel/branches', why: 'parallel@1 needs to run the branches at the same time' }];
    return { requires, issues };
  },

  async run(context) {
    const block = parallelBlock(context.crew);
    const results = await Promise.all(block.branches.map((branch) => context.runUnit(branch.run, branch.task ? `${branch.task}\n\n${context.input}` : context.input)));
    const outputs: Record<string, string> = {};
    block.branches.forEach((branch, i) => {
      outputs[branch.key] = results[i]!.answer ?? '';
    });
    let answer: string;
    if ('member' in block.gather) {
      const listing = reduce(outputs, 'concat');
      const outcome = await context.runUnit(block.gather.member, `${context.input}\n\nThe results of the parallel branches, each under its key:\n\n${listing}\n\nGather them into one answer to the input above.`, { visibility: 'private' });
      answer = outcome.answer ?? '';
    } else {
      answer = reduce(outputs, block.gather.reducer);
    }
    const outcome: PatternOutcome = { status: 'ok', answer, outputs };
    return outcome;
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = parallel;
