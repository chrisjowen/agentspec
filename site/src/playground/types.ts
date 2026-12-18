/*
 * Shared types for the playground client: the request/response shapes the runner speaks,
 * and the small view types the rendering modules hand back and forth.
 */

import type { Catalogue } from '../lib/catalogue.ts';

export type { Catalogue, StarterView } from '../lib/catalogue.ts';
export type Json = Record<string, any>;
export type HarnessId = 'claude-agent-sdk' | 'pi' | 'deepagents';
export type Support = 'native' | 'emulated' | 'coordinated' | 'unsupported';

export interface Problem {
  file: string;
  code: string;
  pointer: string;
  message: string;
  line?: number;
}

export interface Check {
  ok: boolean;
  kind?: 'agent' | 'crew';
  stage?: 'invalid' | 'sandbox' | 'harness';
  problems: Problem[];
  bindings: { agent: string; model: string; family: string }[];
  clamped: string[];
  /** The entry's catalogue metadata (title, tags, maturity, icon, starter prompts), once it has loaded. Presentation only. */
  catalogue?: Catalogue;
}

export interface Model {
  id: string;
  label: string;
  claude: boolean;
  input: number;
  output: number;
}

export interface PageData {
  presets: Record<string, { files: Record<string, string> }>;
  rows: Record<HarnessId, { part: string; support: Support; how: string }[]>;
}

export interface TraceEntry {
  id: number;
  t: number;
  kind: string;
  name: string;
  what: string;
  verdict?: string;
  via?: [Support, string];
  data?: unknown;
  ask?: { id: string; done?: boolean };
}

export interface ToolView {
  done(text: string, color?: string): void;
  sources(results: { title: string; url: string }[]): void;
}

export interface RunView {
  body: HTMLElement;
  members: string[];
  round: number | undefined;
  voting: boolean;
  /** Message ids by the round they belong to, so a blind round's replies unseal together. */
  sealed: Map<number, HTMLElement[]>;
  messages: number;
  counter(): void;
  active(member: string | undefined): void;
}
