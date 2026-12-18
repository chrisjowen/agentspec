import { blockOf, parseChoice, typedChoice, unitOf, type PatternOutcome, type PatternStrategy, type ResolvedCrew } from '@crewcompose/adapter';

interface ReviewBlock {
  generator: unknown;
  critic: unknown;
  criteria?: string;
  passes: string[];
}

function reviewBlock(crew: ResolvedCrew): ReviewBlock {
  const block = blockOf(crew);
  const out: ReviewBlock = {
    generator: block.generator,
    critic: block.critic,
    passes: Array.isArray(block.passes) ? block.passes.map(String) : ['pass'],
  };
  if (typeof block.criteria === 'string') out.criteria = block.criteria;
  return out;
}

/**
 * The verdict of a critic's outcome: its decision when it has one, else the `verdict` field of
 * its typed output (a critic that declares an output), else the first verdict its answer names.
 */
export function verdictOf(outcome: PatternOutcome, options: readonly string[]): string | undefined {
  if (outcome.decision !== undefined) return outcome.decision;
  if (outcome.status !== 'ok') return undefined;
  return typedChoice(outcome.output, options)?.toLowerCase() ?? parseChoice(outcome.answer ?? '', options);
}

/**
 * review@1: the generator drafts an answer, then the critic reviews the draft and passes or
 * fails it. The outcome's answer is the draft, its decision `pass` or `fail`, and both the
 * draft and the critique are kept as outputs, so a loop@1 around it revises on the feedback.
 */
export const review: PatternStrategy = {
  id: 'review',
  major: 1,

  async run(context) {
    const block = reviewBlock(context.crew);
    const options = [...new Set([...block.passes, 'fail'])];
    const drafted = await context.runUnit(block.generator, context.input);
    const draft = drafted.answer ?? '';
    const criteria = block.criteria ? ` against these criteria: ${block.criteria}` : '';
    const member = unitOf(block.critic);
    const ask = member && 'member' in member
      ? `${context.input}\n\nReview the draft answer below${criteria}. Put ${options.join(' or ')} alone on the first line, then your feedback.\n\nDraft:\n${draft}`
      : `${context.input}\n\nReview this draft answer${criteria}:\n\n${draft}`;
    const critique = await context.runUnit(block.critic, ask, { visibility: 'private' });
    const verdict = verdictOf(critique, options);
    const passed = verdict !== undefined && block.passes.includes(verdict);
    return { status: 'ok', answer: draft, decision: passed ? 'pass' : 'fail', outputs: { draft, review: critique.answer ?? '' } };
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = review;
