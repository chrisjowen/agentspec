import { blockOf, typedChoice, type PatternOutcome, type PatternStrategy, type ResolvedCrew, type UnsupportedIssue } from '@crewcompose/adapter';

interface LoopBlock {
  body: unknown;
  maxIterations: number;
  until?: { decision: string } | { says: string };
}

function loopBlock(crew: ResolvedCrew): LoopBlock {
  const block = blockOf(crew);
  const until = (block.until ?? {}) as Record<string, unknown>;
  const out: LoopBlock = { body: block.body, maxIterations: typeof block.max_iterations === 'number' ? block.max_iterations : 1 };
  if (typeof until.decision === 'string') out.until = { decision: until.decision };
  else if (typeof until.says === 'string') out.until = { says: until.says };
  return out;
}

/** Whether an iteration's outcome meets the bar. `says` reads a typed `verdict` (or `decision`) field first, then the answer's first line. */
export function meets(outcome: PatternOutcome, until: LoopBlock['until']): boolean {
  if (!until) return false;
  if ('decision' in until) return outcome.decision === until.decision;
  const typed = typedChoice(outcome.output);
  if (typed !== undefined) return typed.toLowerCase() === until.says.toLowerCase();
  const first = (outcome.answer ?? '').split('\n')[0]!.trim().replace(/[.!:]+$/, '');
  return first.toLowerCase() === until.says.toLowerCase();
}

/** The input for iteration `n`: the crew's input, then the previous result and the notes kept with it. */
export function iterationInput(input: string, n: number, max: number, previous: PatternOutcome | undefined): string {
  if (!previous) return input;
  const answer = previous.answer ?? '';
  const notes = Object.entries(previous.outputs ?? {})
    .filter(([, text]) => text !== answer)
    .map(([key, text]) => `\n\n${key}:\n${text}`)
    .join('');
  return `${input}\n\nThis is iteration ${n} of ${max}. Improve on the previous result.\n\nThe previous result:\n${answer}${notes}`;
}

/**
 * loop@1: iterative refinement. The body runs on the input, then again on the input with its
 * previous result (and that result's notes, such as review@1's critique), until the result
 * meets `until`, a guard on `on_iteration_end` escalates, or `max_iterations` is reached.
 */
export const loop: PatternStrategy = {
  id: 'loop',
  major: 1,

  check(crew) {
    const block = loopBlock(crew);
    const issues: UnsupportedIssue[] = [];
    if (crew.limits.maxRounds !== undefined && block.maxIterations > crew.limits.maxRounds) {
      issues.push({ part: 'crew.limits', pointer: '/loop/max_iterations', message: `${block.maxIterations} iterations exceed limits.max_rounds (${crew.limits.maxRounds})` });
    }
    return { requires: [], issues };
  },

  async run(context) {
    const block = loopBlock(context.crew);
    let last: PatternOutcome | undefined;
    let met = false;
    let iteration = 0;
    while (iteration < block.maxIterations && !met) {
      iteration++;
      last = await context.runUnit(block.body, iterationInput(context.input, iteration, block.maxIterations, last), { round: iteration });
      met = meets(last, block.until);
      const end = await context.emit('on_iteration_end', { iteration, ...(last.decision !== undefined ? { decision: last.decision } : {}), met });
      // A guard that denies escalates: the bar is met, as the guard decided.
      if (end.verdict === 'deny') met = true;
    }
    const outcome: PatternOutcome = { ...last!, outputs: { ...last!.outputs, iterations: String(iteration) } };
    if (block.until && !met) outcome.status = 'no-decision';
    return outcome;
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = loop;
