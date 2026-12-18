import type { Check, HarnessId, Json, Model, PageData, RunView, ToolView, TraceEntry } from './types.ts';
import { HARNESSES } from './harnesses.ts';
import { PRESETS } from './presets.ts';

/* ===================================================================== state */

export const S = {
  data: undefined as unknown as PageData,
  preset: 'support',
  harness: 'claude-agent-sdk' as HarnessId,
  model: '',
  files: {} as Record<string, string>,
  file: '',
  tab: 'file' as 'file' | 'map',
  parsed: {} as Record<string, Json>,
  check: undefined as Check | undefined,
  checking: false,
  checkSeq: 0,
  status: undefined as Json | undefined,
  reachable: true,
  models: [] as Model[],
  /** `turns`: how many turns the session has run; a starter prompt with params needs a session with none. */
  session: undefined as { id: string; key: string; check: Check; turns: number } | undefined,
  busy: false,
  events: [] as TraceEntry[],
  filter: 'all',
  seq: 0,
  t0: 0,
  sessionUsd: 0,
  tokens: 0,
  run: undefined as RunView | undefined,
  tools: new Map<string, ToolView>(),
};

export const $ = (id: string) => document.getElementById(id)!;
export const H = () => HARNESSES[S.harness];
export const P = () => PRESETS[S.preset]!;
