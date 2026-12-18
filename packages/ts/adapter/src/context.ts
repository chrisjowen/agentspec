import { ModelError } from './fallback.ts';
import type { Policy } from './policy.ts';

/** `model.context` (agent/v1 §5.7), parsed. */
export interface ContextPolicy {
  strategy: 'compact' | 'truncate' | 'fail';
  /** The threshold: a share of the active window (0–1], or a token count. */
  at: { share: number } | { tokens: number };
  keep: { firstTurns: number; lastTurns: number; tools: string[] };
  summarizer?: { prefer: string[] } | { handler: string; with: Record<string, unknown> };
  maxCompactions?: number;
}

/**
 * One item of what the model sees, as an adapter hands its history to the policy. `turn`
 * is the user turn it belongs to (1-based). The system prompt and skills are not items:
 * they are always kept.
 */
export interface TranscriptItem {
  kind: 'user' | 'assistant' | 'tool' | 'summary' | 'marker';
  text: string;
  turn: number;
  /** The tool, for `tool` items. */
  tool?: string;
}

/** A summariser the host registers by name (`summarizer: { handler }`), bound when the agent loads. */
export type Summarizer = (items: TranscriptItem[], config: Record<string, unknown>) => string | Promise<string>;

/** How an adapter summarises with a model: the families to prefer (undefined: the active model). */
export type ModelSummarize = (items: TranscriptItem[], prefer: string[] | undefined) => Promise<string>;

/** Parse a validated `model.context` block. */
export function parseContextPolicy(raw: Record<string, unknown>, tokens: (value: number | string) => number): ContextPolicy {
  const keep = (raw.keep ?? {}) as { first_turns?: number; last_turns?: number; tools?: string[] };
  const at = raw.at ?? '80%';
  const policy: ContextPolicy = {
    strategy: raw.strategy as ContextPolicy['strategy'],
    at: typeof at === 'string' && at.endsWith('%') ? { share: Number(at.slice(0, -1)) / 100 } : { tokens: tokens(at as number | string) },
    keep: { firstTurns: keep.first_turns ?? 1, lastTurns: keep.last_turns ?? 2, tools: keep.tools ?? [] },
  };
  const summarizer = raw.summarizer as { prefer?: string[]; handler?: string; with?: Record<string, unknown> } | undefined;
  if (summarizer?.prefer) policy.summarizer = { prefer: summarizer.prefer };
  else if (summarizer?.handler) policy.summarizer = { handler: summarizer.handler, with: summarizer.with ?? {} };
  if (typeof raw.max_compactions === 'number') policy.maxCompactions = raw.max_compactions;
  return policy;
}

/**
 * A session's context policy. Before each model call the adapter hands it the history and
 * the tokens the call would send; past the threshold it truncates, compacts (with
 * `before_compaction` and `after_compaction` guarding the summary) or fails with
 * `context_exceeded`, which fallback (§5.6) may answer with a larger model.
 */
export class ContextManager {
  readonly policy: ContextPolicy;
  readonly #events: Policy;
  readonly #summarizers: Record<string, Summarizer>;
  /** Compactions so far in the session. */
  compactions = 0;

  constructor(policy: ContextPolicy, events: Policy, summarizers: Record<string, Summarizer>) {
    this.policy = policy;
    this.#events = events;
    this.#summarizers = summarizers;
  }

  /** Whether a call sending `tokens` to a model with `window` tokens reaches the threshold. */
  reached(tokens: number, window: number | undefined): boolean {
    const at = 'tokens' in this.policy.at ? this.policy.at.tokens : window === undefined ? Number.POSITIVE_INFINITY : this.policy.at.share * window;
    return tokens >= at;
  }

  /** Apply the policy: the items to send instead, or a `context_exceeded` error. */
  async apply(items: TranscriptItem[], tokens: number, window: number | undefined, summarize: ModelSummarize): Promise<TranscriptItem[]> {
    if (!this.reached(tokens, window)) return items;
    const { strategy, maxCompactions } = this.policy;
    const fail = (why: string) => new ModelError('context_exceeded', `the conversation reached the context threshold (${tokens} tokens): ${why}`);
    if (strategy === 'fail') throw fail('model.context.strategy is fail');
    const removable = this.#removable(items);
    if (removable.length === 0) throw fail('everything left is kept');
    if (strategy === 'truncate') {
      const dropped = removable.length;
      return this.#replace(items, removable, { kind: 'marker', text: `[${dropped} earlier item${dropped === 1 ? '' : 's'} dropped to fit the context window]`, turn: items[removable[0]!]!.turn });
    }
    if (maxCompactions !== undefined && this.compactions >= maxCompactions) throw fail(`max_compactions (${maxCompactions}) reached`);
    const chosen = removable.map((i) => items[i]!);
    const before = await this.#events.evaluate('before_compaction', { items: chosen, tokens, ...(window !== undefined ? { window } : {}) });
    if (before.verdict === 'deny') throw fail(`before_compaction denied: ${before.reason ?? 'denied'}`);
    const summarizer = this.policy.summarizer;
    const summary =
      summarizer && 'handler' in summarizer
        ? await this.#summarizers[summarizer.handler]!(chosen, summarizer.with)
        : await summarize(chosen, summarizer?.prefer);
    const after = await this.#events.evaluate('after_compaction', { summary, replaced: chosen.length });
    if (after.verdict === 'deny') throw fail(`after_compaction denied: ${after.reason ?? 'denied'}`);
    this.compactions++;
    return this.#replace(items, removable, { kind: 'summary', text: summary, turn: chosen[0]!.turn });
  }

  /** Indexes of the items neither `keep` nor the policy protects. */
  #removable(items: TranscriptItem[]): number[] {
    const { firstTurns, lastTurns, tools } = this.policy.keep;
    const last = Math.max(0, ...items.map((item) => item.turn));
    return items.flatMap((item, i) => {
      if (item.turn <= firstTurns || item.turn > last - lastTurns) return [];
      if (item.kind === 'tool' && item.tool !== undefined && tools.includes(item.tool)) return [];
      return [i];
    });
  }

  /** Replace `removed` with one item, taking the place of its first index; items `keep` protects keep their order. */
  #replace(items: TranscriptItem[], removed: number[], replacement: TranscriptItem): TranscriptItem[] {
    const gone = new Set(removed);
    const out: TranscriptItem[] = [];
    items.forEach((item, i) => {
      if (i === removed[0]) out.push(replacement);
      if (!gone.has(i)) out.push(item);
    });
    return out;
  }
}
