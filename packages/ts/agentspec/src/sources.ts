import type { DiagnosticCode } from './diagnostics.ts';
import { handlerWithValidator, type HandlerCatalog } from './handlers.ts';
import { isObject, pointer, suggest } from './locations.ts';
import { schemaIssues } from './schemas.ts';

/** A tool the runtime generates for a memory or knowledge source (§6.6, §6.7). */
export interface GeneratedTool {
  name: string;
  block: 'memory' | 'knowledge';
  source: string;
}

/**
 * The tools an agent's `memory` and `knowledge` blocks generate: `recall_<name>` for
 * `read: tool` (the default), `remember_<name>` for `write: tool`, and `search_<name>` for a
 * knowledge source with `search: tool` (the default).
 */
export function generatedTools(doc: unknown): GeneratedTool[] {
  const out: GeneratedTool[] = [];
  if (!isObject(doc)) return out;
  if (isObject(doc.memory)) {
    for (const [name, entry] of Object.entries(doc.memory)) {
      if (!isObject(entry)) continue;
      if ((entry.read ?? 'tool') === 'tool') out.push({ name: `recall_${name}`, block: 'memory', source: name });
      if (entry.write === 'tool') out.push({ name: `remember_${name}`, block: 'memory', source: name });
    }
  }
  if (isObject(doc.knowledge)) {
    for (const [name, entry] of Object.entries(doc.knowledge)) {
      if (isObject(entry) && (entry.search ?? 'tool') === 'tool') out.push({ name: `search_${name}`, block: 'knowledge', source: name });
    }
  }
  return out;
}

/**
 * Check the `memory` and `knowledge` blocks beyond their schema: generated tool names must
 * not collide with the agent's own tools, and, given the runtime's catalogue, every provider
 * must be registered for its kind and its `with:` must match the provider's schema.
 */
export function checkSources(doc: Record<string, unknown>, catalog: HandlerCatalog | undefined, add: (code: DiagnosticCode, ptr: string, message: string) => void): void {
  const declared = isObject(doc.tools) ? new Set(Object.keys(doc.tools)) : new Set<string>();
  for (const tool of generatedTools(doc)) {
    if (declared.has(tool.name)) {
      add('schema', pointer(['tools', tool.name]), `tool "${tool.name}" collides with the tool ${tool.block}.${tool.source} generates; rename one of them`);
    }
  }
  if (!catalog) return;
  for (const block of ['memory', 'knowledge'] as const) {
    const sources = doc[block];
    if (!isObject(sources)) continue;
    for (const [name, entry] of Object.entries(sources)) {
      if (!isObject(entry) || typeof entry.provider !== 'string') continue;
      const at = pointer([block, name]);
      const info = Object.hasOwn(catalog, entry.provider) ? catalog[entry.provider] : undefined;
      if (!info) {
        const hint = suggest(entry.provider, Object.keys(catalog).filter((k) => catalog[k]?.kinds?.includes(block)));
        add('unknown-provider', `${at}/provider`, `unknown ${block} provider "${entry.provider}"${hint ? ` (did you mean "${hint}"?)` : ''}`);
        continue;
      }
      if (!info.kinds?.includes(block)) {
        add('provider-kind', `${at}/provider`, `"${entry.provider}" is not registered as a ${block} provider`);
        continue;
      }
      const validate = handlerWithValidator(info);
      if (validate && !validate(entry.with ?? {})) {
        for (const issue of schemaIssues(validate.errors)) {
          add('provider-with', `${at}/with${issue.pointer}`, `${issue.message} (schema from provider "${entry.provider}")`);
        }
      }
    }
  }
}
