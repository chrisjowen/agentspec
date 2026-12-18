import { referenceAdapter } from '../conformance/reference.ts';
import { HandlerRegistry, type JudgeRequest } from '../handlers.ts';
import type { EvalHost } from './types.ts';

/** The text a judge assesses: the result's final text. */
function finalText(request: JudgeRequest): string {
  return typeof request.result.text === 'string' ? request.result.text : '';
}

/**
 * The sample judge every runner registers (`keyword-judge`): passes when the final text contains
 * every word of `all`, at least one of `any` and none of `none` (case-insensitive). Its score is
 * the share of checks that held. A stand-in for an LLM judge, so example evals run offline.
 */
export function keywordJudge(request: JudgeRequest, config: Record<string, unknown>) {
  const text = finalText(request).toLowerCase();
  const list = (key: string) => (Array.isArray(config[key]) ? (config[key] as unknown[]).map((w) => String(w).toLowerCase()) : []);
  const checks = [
    ...list('all').map((w) => ({ ok: text.includes(w), why: `missing "${w}"` })),
    ...(list('any').length > 0 ? [{ ok: list('any').some((w) => text.includes(w)), why: `none of ${JSON.stringify(list('any'))}` }] : []),
    ...list('none').map((w) => ({ ok: !text.includes(w), why: `contains "${w}"` })),
  ];
  const failed = checks.filter((c) => !c.ok);
  return { pass: failed.length === 0, score: checks.length === 0 ? 1 : (checks.length - failed.length) / checks.length, ...(failed.length > 0 ? { reason: failed.map((c) => c.why).join('; ') } : {}) };
}

const KEYWORD_SCHEMA = {
  type: 'object',
  properties: {
    all: { type: 'array', items: { type: 'string' } },
    any: { type: 'array', items: { type: 'string' } },
    none: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
};

/**
 * The sample handlers of the repository's example runtime (examples/handlers.yaml) and of the
 * conformance suite, with behaviour an offline eval can rely on: `ask-on` asks, `deny-on`
 * denies (with `with.reason`), `allow` and `redact-pii` allow, recording hooks do nothing, and `keyword-judge` judges.
 */
export function sampleHandlers(): HandlerRegistry {
  return new HandlerRegistry()
    .hook('record', () => {})
    .hook('audit-log', () => {}, { schema: { type: 'object', properties: { level: { enum: ['debug', 'info', 'warn'] } }, additionalProperties: false } })
    .hook('status-log', () => {})
    .guard('allow', () => 'allow')
    .guard('redact-pii', () => 'allow')
    .guard('ask-on', () => ({ verdict: 'ask', reason: 'needs a human' }))
    .guard('deny-on', (_event, config) => ({ verdict: 'deny', reason: typeof config.reason === 'string' ? config.reason : 'denied by deny-on' }))
    .judge('keyword-judge', keywordJudge, { description: 'Passes when the final text has the given words.', schema: KEYWORD_SCHEMA });
}

/** The default eval host: the reference adapter on a scripted model (cases answer from `script`) with the sample handlers. */
export function referenceHost(): EvalHost {
  return { adapter: (model) => referenceAdapter(model), handlers: sampleHandlers() };
}
