import type { HarnessId, Support } from './types.ts';

/* ===================================================================== harnesses */

export interface Harness {
  name: string;
  short: string;
  pkg: string;
  cls: string;
  /** Where each kind of event is intercepted on this harness, from its adapter README. */
  via: Record<'session' | 'turn' | 'response' | 'toolBefore' | 'toolAfter' | 'ask', [Support, string]>;
  delegate: [Support, string];
  crew: Record<string, boolean>;
}

export const HARNESSES: Record<HarnessId, Harness> = {
  'claude-agent-sdk': {
    name: 'Claude Agent SDK',
    short: 'Claude',
    pkg: '@crewcompose/adapter-claude-agent-sdk',
    cls: 'ClaudeAgentSdkAdapter',
    via: {
      session: ['emulated', 'core, around the SDK session'],
      turn: ['emulated', 'core, around each streamed user message'],
      response: ['emulated', 'core, on the result text'],
      toolBefore: ['native', 'PreToolUse hook callback'],
      toolAfter: ['native', 'PostToolUse hook callback'],
      ask: ['emulated', 'host approver inside PreToolUse'],
    },
    delegate: ['native', "native sub-agent: an agents definition run by Claude Code's Agent tool"],
    crew: { native_subagents: true, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true },
  },
  pi: {
    name: 'Pi',
    short: 'Pi',
    pkg: '@crewcompose/adapter-pi',
    cls: 'PiAdapter',
    via: {
      session: ['emulated', 'core, around the Pi session'],
      turn: ['emulated', 'core, around each session.prompt'],
      response: ['emulated', 'core, on the last assistant text'],
      toolBefore: ['native', 'inline extension, tool_call event'],
      toolAfter: ['native', 'inline extension, tool_result event'],
      ask: ['emulated', 'host approver inside the tool_call handler'],
    },
    delegate: ['coordinated', 'the lead gets one tool per delegate (Pi has no sub-agents)'],
    crew: { native_subagents: false, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: true },
  },
  deepagents: {
    name: 'Deep Agents',
    short: 'Deep Agents',
    pkg: '@crewcompose/adapter-deepagents',
    cls: 'DeepAgentsAdapter',
    via: {
      session: ['emulated', 'core, around the deep agent session'],
      turn: ['emulated', 'core, around each invoke'],
      response: ['emulated', 'core, on the final message'],
      toolBefore: ['native', 'wrapToolCall middleware'],
      toolAfter: ['native', 'wrapToolCall middleware'],
      ask: ['emulated', 'host approver inside the middleware'],
    },
    delegate: ['native', 'native sub-agent: the deepagents task tool'],
    crew: { native_subagents: true, parallel_sessions: true, structured_output: false, streaming: false, cost_reporting: false },
  },
};

export const CREW_CAPS: [string, string][] = [
  ['native_subagents', "Runs crew delegates as the harness's own sub-agents (orchestrator@1)."],
  ['parallel_sessions', 'Runs several sessions at once (committee@1 parallel, parallel@1).'],
  ['structured_output', 'Returns output that follows a JSON Schema.'],
  ['streaming', 'Streams a reply as it is produced.'],
  ['cost_reporting', 'Reports what each turn cost (crew limits.budget_usd).'],
];
