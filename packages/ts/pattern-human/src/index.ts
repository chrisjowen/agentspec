import { blockOf, type CrewContext, type GateDecision, type GateVerdict, type HumanRequest, type PatternStrategy, type ResolvedCrew, type UnsupportedIssue } from '@crewcompose/adapter';

interface HumanBlock {
  body: unknown;
  question: string;
  by: string[];
  maxFixes: number;
  then?: unknown;
}

function humanBlock(crew: ResolvedCrew): HumanBlock {
  const block = blockOf(crew);
  const out: HumanBlock = {
    body: block.body,
    question: typeof block.question === 'string' ? block.question : 'Approve this result?',
    by: Array.isArray(block.by) ? block.by.map(String) : ['human'],
    maxFixes: typeof block.max_fixes === 'number' ? block.max_fixes : 1,
  };
  if (block.then !== undefined) out.then = block.then;
  return out;
}

const decision = (result: GateDecision | GateVerdict): GateDecision => (typeof result === 'string' ? { verdict: result } : result);

/**
 * Decide one approval as a crew/v2 gate: each decider in order, a `handler:<name>` gate handler
 * or the host's human channel; one that answers `ask` passes it on, and when all ask it is denied.
 */
export async function decide(context: CrewContext, block: HumanBlock, request: Omit<HumanRequest, 'passed'>): Promise<GateDecision & { by: string }> {
  const passed: string[] = [];
  for (const decider of block.by) {
    let result: GateDecision;
    if (decider === 'human') result = await context.human!.ask({ ...request, passed: [...passed] }, context.signal);
    else result = decision(await context.handlers.getGate(decider.slice('handler:'.length))!({ ...request, passed: [...passed] }, {}));
    if (result.verdict !== 'ask') return { ...result, by: decider };
    passed.push(decider);
  }
  return { verdict: 'deny', reason: `every decider passed the approval on (${passed.join(', ')})`, by: 'none' };
}

/**
 * human@1: human in the loop. The body prepares a result and the run pauses until it is
 * decided: approve continues (to `then`, when there is one), fix sends the body back with the
 * instructions (up to `max_fixes` times), deny stops the run with no decision.
 */
export const human: PatternStrategy = {
  id: 'human',
  major: 1,

  check(crew, _members, context) {
    const block = humanBlock(crew);
    const issues: UnsupportedIssue[] = [];
    block.by.forEach((decider, i) => {
      if (decider === 'human') {
        if (i !== block.by.length - 1) issues.push({ part: 'crew.human', pointer: `/human/by/${i}`, message: 'human must be the last decider: a person never passes a decision on' });
        if (!context.human) issues.push({ part: 'crew.human', pointer: `/human/by/${i}`, message: 'human@1 asks a person, but the host gave the crew no human channel' });
      } else if (!context.handlers?.getGate(decider.slice('handler:'.length))) {
        issues.push({ part: 'crew.human', pointer: `/human/by/${i}`, message: `no gate handler "${decider.slice('handler:'.length)}" is registered` });
      }
    });
    return { requires: [], issues };
  },

  async run(context) {
    const block = humanBlock(context.crew);
    let input = context.input;
    for (let visit = 1; ; visit++) {
      const prepared = await context.runUnit(block.body, input);
      const proposal = prepared.answer ?? '';
      let decided = await decide(context, block, {
        id: `${context.runId}:human:${visit}`,
        workflow: context.crew.name,
        key: context.runId,
        gate: 'approval',
        question: `${block.question}\n\n${proposal}`,
        context: { input: context.input, proposal },
        verdicts: ['approve', 'fix', 'deny'],
      });
      // A guard on on_approval can veto what the deciders said.
      const veto = await context.emit('on_approval', { visit, verdict: decided.verdict, by: decided.by, ...(decided.reason !== undefined ? { reason: decided.reason } : {}) });
      if (veto.verdict === 'deny') decided = { verdict: 'deny', reason: veto.reason ?? 'denied by an on_approval guard', by: decided.by };
      const outputs = { proposal, ...(decided.instructions !== undefined ? { instructions: decided.instructions } : {}) };
      if (decided.verdict === 'approve') {
        if (block.then === undefined) return { status: 'ok', answer: proposal, decision: 'approve', outputs };
        const conditions = decided.instructions ? `\n\nConditions of the approval:\n${decided.instructions}` : '';
        const done = await context.runUnit(block.then, `${context.input}\n\nThis result was approved:\n${proposal}${conditions}`);
        return { status: done.status, answer: done.answer ?? '', decision: 'approve', outputs };
      }
      if (decided.verdict === 'fix' && visit <= block.maxFixes) {
        input = `${context.input}\n\nYour previous result was sent back for changes:\n${decided.instructions ?? decided.reason ?? 'no instructions given'}\n\nYour previous result:\n${proposal}`;
        continue;
      }
      return { status: 'no-decision', answer: proposal, decision: decided.verdict, outputs };
    }
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = human;
