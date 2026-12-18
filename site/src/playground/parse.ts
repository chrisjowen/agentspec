import { parse as parseYaml } from 'yaml';
import type { Json } from './types.ts';
import { P, S } from './state.ts';
import { ioNeeds } from './io.ts';

/* ===================================================================== local reading of the files */

export function parseAll(): void {
  const parsed: Record<string, Json> = {};
  for (const [path, text] of Object.entries(S.files)) {
    if (!/\.ya?ml$/.test(path)) continue;
    try {
      const doc = parseYaml(text);
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) parsed[path] = doc as Json;
    } catch {
      // The runner reports the syntax error.
    }
  }
  S.parsed = parsed;
}

export const mainDoc = () => S.parsed[P().main];
export const agentDocs = () => Object.entries(S.parsed).filter(([, d]) => d.spec === 'agent/v1');

/** The capability rows this file set uses, by their README labels. */
export function usedParts(): Set<string> {
  const used = new Set(['`prompt` / `prompt_ref`', '`model.prefer`', '`on_session_start`, `on_session_end`', '`before_turn`, `after_turn`', '`before_response`']);
  for (const [, d] of agentDocs()) {
    if (d.model?.reasoning) used.add('`model.reasoning`');
    if (d.model?.min_context) used.add('`model.min_context`');
    if (d.model?.fallback) used.add('`model.fallback` (switching models mid-session)');
    if (d.model?.context) used.add('`model.context` (compact, truncate or fail)');
    if (d.limits?.max_steps) used.add('`limits.max_steps`');
    if (d.limits?.tokens) used.add('`limits.tokens`');
    if (d.params) used.add('`params`');
    for (const t of Object.values((d.tools ?? {}) as Json)) {
      if (t?.type === 'function') used.add('function tools');
      if (t?.type === 'agent') used.add('agent tools (sub-agents)');
      if (t?.use) used.add('tool sets (`use:`)');
    }
    if (d.mcp) used.add('MCP, local (stdio)');
    if (d.skills) used.add('`skills`');
    if (d.hooks?.before_tool_call || d.hooks?.after_tool_call || d.guards?.before_tool_call || d.guards?.after_tool_call || d.tools) used.add('`before_tool_call`, `after_tool_call`');
    if (JSON.stringify(d.guards ?? {}).includes('ask-on')) used.add('guard verdict `ask`');
    if (d.extensions) used.add('extension blocks');
    for (const need of ioNeeds(d)) used.add(need.label);
  }
  return used;
}
