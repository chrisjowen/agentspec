/*
 * The playground page's client. It edits a file set, asks the runner to check it (the
 * reference validator, the sandbox and the harness's load-time refusals), opens a session
 * and streams each turn's events: every agent/v1 and crew/v1 event with its guards' verdicts
 * and hooks, each model call's cost, and the guards' `ask`s, which wait for the visitor.
 */
import type { HarnessId, PageData } from './types.ts';
import { HARNESSES } from './harnesses.ts';
import { PRESETS } from './presets.ts';
import { $, S } from './state.ts';
import { refreshStatus } from './network.ts';
import { loadPreset, setView, wire } from './wiring.ts';

export function start(): void {
  S.data = JSON.parse($('pg-data').textContent ?? '{}') as PageData;
  wire();
  const q = new URLSearchParams(location.search);
  const harness = q.get('harness');
  if (harness && harness in HARNESSES) S.harness = harness as HarnessId;
  const example = q.get('example');
  loadPreset(example && PRESETS[example] ? example : 'support');
  setView(matchMedia('(max-width: 759px)').matches ? 'chat' : 'config');
  void refreshStatus();
  setInterval(() => void refreshStatus(), 60_000);
}
