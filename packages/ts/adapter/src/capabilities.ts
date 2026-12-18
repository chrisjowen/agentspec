import { CREW_CAPABILITIES, type CrewCapability } from 'agentspec';
import type { CrewCapabilities } from './crew/types.ts';
import { UnsupportedFeatureError, type UnsupportedIssue } from './errors.ts';
import { MODALITIES } from './media.ts';
import type { ResolvedAgent } from './types.ts';

/** How a harness carries one part of agent/v1. */
export type Support = 'native' | 'emulated' | 'unsupported';

export interface Capability {
  support: Support;
  /** How the part maps, in one sentence, for the README's capability matrix. */
  note: string;
}

/** Every part of agent/v1 an adapter declares support for, in README order. */
export const CAPABILITY_PARTS = [
  'prompt',
  'model.prefer',
  'model.reasoning',
  'model.min_context',
  'model.fallback',
  'model.context',
  'params',
  'tools.function',
  'tools.toolset',
  'tools.agent',
  'tools.remote',
  'mcp.local',
  'mcp.remote',
  'mcp.registered',
  'mcp.tool_allowlist',
  'skills',
  'events.session',
  'events.turn',
  'events.tool',
  'events.response',
  'events.extension',
  'guards.ask',
  'limits.steps',
  'limits.tokens',
  'extensions',
  'output.json',
  'output.ui',
  'io.input.image',
  'io.input.audio',
  'io.input.video',
  'io.input.file',
  'io.output.image',
  'io.output.audio',
  'io.output.video',
  'io.output.file',
] as const;

export type CapabilityPart = (typeof CAPABILITY_PARTS)[number];

export type CapabilityMatrix = Record<CapabilityPart, Capability>;

const PART_LABELS: Record<CapabilityPart, string> = {
  prompt: '`prompt` / `prompt_ref`',
  'model.prefer': '`model.prefer`',
  'model.reasoning': '`model.reasoning`',
  'model.min_context': '`model.min_context`',
  'model.fallback': '`model.fallback` (switching models mid-session)',
  'model.context': '`model.context` (compact, truncate or fail)',
  params: '`params`',
  'tools.function': 'function tools',
  'tools.toolset': 'tool sets (`use:`)',
  'tools.agent': 'agent tools (sub-agents)',
  'tools.remote': 'remote agent tools (`remote:`)',
  'mcp.local': 'MCP, local (stdio)',
  'mcp.remote': 'MCP, remote (HTTP)',
  'mcp.registered': 'MCP, registered (`mcp://`)',
  'mcp.tool_allowlist': 'MCP `tools` allow-list',
  skills: '`skills`',
  'events.session': '`on_session_start`, `on_session_end`',
  'events.turn': '`before_turn`, `after_turn`',
  'events.tool': '`before_tool_call`, `after_tool_call`',
  'events.response': '`before_response`',
  'events.extension': 'extension-defined events',
  'guards.ask': 'guard verdict `ask`',
  'limits.steps': '`limits.max_steps`',
  'limits.tokens': '`limits.tokens`',
  extensions: 'extension blocks',
  'output.json': '`output` (`kind: json`)',
  'output.ui': '`output` (`kind: ui`, ui@1)',
  'io.input.image': 'io: image input',
  'io.input.audio': 'io: audio input',
  'io.input.video': 'io: video input',
  'io.input.file': 'io: file input',
  'io.output.image': 'io: image output',
  'io.output.audio': 'io: audio output',
  'io.output.video': 'io: video output',
  'io.output.file': 'io: file output',
};

/** The io capability parts (agent/v1 §5.5), which the core enforces itself. */
export const IO_PARTS = CAPABILITY_PARTS.filter((part) => part.startsWith('io.'));

/**
 * Parts the core carries out itself (io, model fallback, model context), so no adapter can drop
 * silently: the agent must refuse to load when the harness marks one of these unsupported.
 */
export const CORE_PARTS: readonly CapabilityPart[] = [...IO_PARTS, 'model.fallback', 'model.context'];

/** The capability matrix as a Markdown table, as each adapter's README shows it. */
export function capabilityTable(matrix: CapabilityMatrix): string {
  const rows = CAPABILITY_PARTS.map((part) => `| ${PART_LABELS[part]} | ${matrix[part].support} | ${matrix[part].note} |`);
  return ['| Part | Support | How |', '| --- | --- | --- |', ...rows].join('\n');
}

const CREW_LABELS: Record<CrewCapability, string> = {
  native_subagents: 'Runs crew delegates as the harness\'s own sub-agents (orchestrator@1).',
  parallel_sessions: 'Runs several sessions at once (committee@1 `parallel`).',
  structured_output: 'Returns output that follows a JSON Schema.',
  streaming: 'Streams a reply as it is produced.',
  cost_reporting: 'Reports what each turn cost (crew `limits.budget_usd`).',
};

/** The crew capability flags as a Markdown table, as each adapter's README shows it. */
export function crewCapabilityTable(crew: CrewCapabilities): string {
  const rows = CREW_CAPABILITIES.map((c) => `| \`${c}\` | ${crew[c] ? 'yes' : 'no'} | ${CREW_LABELS[c]} |`);
  rows.push(
    `| \`delegate_usage_reporting\` | ${crew.delegate_usage_reporting ? 'yes' : 'no'} | Attributes a native sub-agent's own usage separately from the lead's total turn (CREW_SPEC.md §12). |`,
  );
  return ['| Capability | Supported | Meaning |', '| --- | --- | --- |', ...rows].join('\n');
}

const SESSION_EVENTS = new Set(['on_session_start', 'on_session_end']);
const TURN_EVENTS = new Set(['before_turn', 'after_turn']);
const TOOL_EVENTS = new Set(['before_tool_call', 'after_tool_call']);

/** The capability parts an agent uses, each with where it uses it. */
export function partsUsed(agent: ResolvedAgent): { part: CapabilityPart; pointer: string }[] {
  const used: { part: CapabilityPart; pointer: string }[] = [{ part: 'prompt', pointer: '/prompt' }];
  if (agent.model) {
    if (agent.model.prefer.length > 0) used.push({ part: 'model.prefer', pointer: '/model/prefer' });
    if (agent.model.reasoning !== undefined) used.push({ part: 'model.reasoning', pointer: '/model/reasoning' });
    if (agent.model.minContext !== undefined) used.push({ part: 'model.min_context', pointer: '/model/min_context' });
    if (agent.model.fallback !== undefined) used.push({ part: 'model.fallback', pointer: '/model/fallback' });
    if (agent.model.context !== undefined) used.push({ part: 'model.context', pointer: '/model/context' });
  }
  const caps = agent.limits?.caps ?? {};
  if (caps.max_steps !== undefined) used.push({ part: 'limits.steps', pointer: '/limits/max_steps' });
  if (caps['tokens.input'] !== undefined || caps['tokens.output'] !== undefined || caps['tokens.total'] !== undefined) used.push({ part: 'limits.tokens', pointer: '/limits/tokens' });
  if (Object.keys(agent.params).length > 0) used.push({ part: 'params', pointer: '/params' });
  for (const tool of agent.tools) {
    if (tool.kind === 'agent') used.push({ part: 'tools.agent', pointer: tool.source });
    else if (tool.kind === 'remote') used.push({ part: 'tools.remote', pointer: tool.source });
    else if (tool.source.startsWith('/')) used.push({ part: 'tools.function', pointer: tool.source });
    else used.push({ part: 'tools.toolset', pointer: `/tools (${tool.source})` });
  }
  for (const server of agent.mcp) {
    const pointer = `/mcp/${server.name}`;
    used.push({ part: server.transport === 'http' ? 'mcp.remote' : 'mcp.local', pointer });
    if (server.ref !== undefined) used.push({ part: 'mcp.registered', pointer });
    if (server.tools) used.push({ part: 'mcp.tool_allowlist', pointer: `${pointer}/tools` });
  }
  if (agent.skills.length > 0) used.push({ part: 'skills', pointer: '/skills' });
  for (const section of ['hooks', 'guards'] as const) {
    for (const [event, entries] of Object.entries(agent[section])) {
      if (entries.length === 0) continue;
      const pointer = `/${section}/${event}`;
      if (SESSION_EVENTS.has(event)) used.push({ part: 'events.session', pointer });
      else if (TURN_EVENTS.has(event)) used.push({ part: 'events.turn', pointer });
      else if (TOOL_EVENTS.has(event)) used.push({ part: 'events.tool', pointer });
      else if (event === 'before_response') used.push({ part: 'events.response', pointer });
      else used.push({ part: 'events.extension', pointer });
    }
  }
  for (const ext of agent.extensions) {
    for (const key of Object.keys(ext.blocks)) used.push({ part: 'extensions', pointer: `/${key}` });
  }
  if (agent.output) used.push({ part: agent.output.kind === 'ui' ? 'output.ui' : 'output.json', pointer: '/output' });
  for (const direction of ['input', 'output'] as const) {
    for (const modality of MODALITIES) {
      if (agent.io[direction][modality]) used.push({ part: `io.${direction}.${modality}`, pointer: `/io/${direction}/${modality}` });
    }
  }
  return used;
}

/**
 * Every use of a part the matrix marks unsupported. A part an older matrix has no row for counts
 * as unsupported. A limit that cannot be counted is `limit-unsupported` (§7.5).
 */
export function unsupportedIssues(agent: ResolvedAgent, matrix: CapabilityMatrix): UnsupportedIssue[] {
  return partsUsed(agent)
    .filter(({ part }) => (matrix[part]?.support ?? 'unsupported') === 'unsupported')
    .map(({ part, pointer }) => ({
      part,
      pointer,
      message: matrix[part]?.note ?? 'the harness does not declare this part',
      ...(part.startsWith('limits.') ? { code: 'limit-unsupported' } : {}),
    }));
}

/** `limits.budget_usd` needs a harness that reports what turns cost (`cost_reporting`). */
export function budgetIssues(limits: ResolvedAgent['limits'], crew: CrewCapabilities): UnsupportedIssue[] {
  if (limits?.caps.budget_usd === undefined || crew.cost_reporting) return [];
  return [{ part: 'limits.budget_usd', pointer: '/limits/budget_usd', code: 'limit-unsupported', message: 'a budget needs to count spend, and this harness does not report cost (cost_reporting)' }];
}

/** Throw {@link UnsupportedFeatureError} if the agent uses anything the harness cannot carry. */
export function assertSupported(harness: string, agent: ResolvedAgent, matrix: CapabilityMatrix, extra: UnsupportedIssue[] = []): void {
  const issues = [...unsupportedIssues(agent, matrix), ...extra];
  if (issues.length > 0) throw new UnsupportedFeatureError(harness, issues);
}
