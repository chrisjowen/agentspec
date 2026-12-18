import { AGENT_TEMPLATE_ROOTS, handlerWithValidator, hasParamTemplate, holes, lookup, render, renderText, rootOf, stringify, TemplateError, test, type Condition, type HandlerCatalog } from 'crewcompose';
import { ParamsError } from './errors.ts';
import type { HandlerEntry, McpServerSpec, ResolvedAgent } from './types.ts';

const holds = (scope: Record<string, unknown>, item: { when?: Condition | undefined }) => item.when === undefined || test(item.when, scope);

/**
 * The agent as one session sees it (SPEC.md §5.2 and §5.3): every `{{params...}}` template in
 * its prompt, tool descriptions, MCP headers and handler `with:` values filled from the
 * session's params, and every tool, sub-agent, MCP server, skill and optional guard whose
 * `when:` does not hold left out. It is worked out once, when the session is set up, so the
 * harness and the model never see a filtered entry. `params` are already validated, with
 * defaults applied. With a handler catalogue, a `with:` that a template filled is checked
 * against its handler's schema. Throws {@link ParamsError} when a template cannot be filled.
 */
export function agentForSession(definition: ResolvedAgent, params: Record<string, unknown>, handlers?: HandlerCatalog): ResolvedAgent {
  const scope = { params };
  const problems: string[] = [];
  const text = (value: string, where: string): string => {
    try {
      return renderText(value, scope, AGENT_TEMPLATE_ROOTS);
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      problems.push(`${where}: ${error.message}`);
      return value;
    }
  };

  const tools = definition.tools.filter((tool) => holds(scope, tool)).map((tool) => ({ ...tool, description: text(tool.description, `tool "${tool.name}" description`) }));
  const mcp = definition.mcp.filter((server) => holds(scope, server)).map((server): McpServerSpec => {
    if (server.transport !== 'http') return server;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(server.headers)) {
      const where = `mcp server "${server.name}" header ${key}`;
      // A param value must not smuggle in a secret placeholder, which the session fills next.
      for (const expression of holes(value)) {
        if (rootOf(expression) === 'params' && stringify(lookup(scope, expression.replace(/\?$/, ''))).includes('${secret:')) {
          problems.push(`${where}: {{${expression}}} holds a \${secret:...} placeholder, which a param may not supply`);
        }
      }
      headers[key] = text(value, where);
    }
    return { ...server, headers };
  });

  const entries = (list: HandlerEntry[], event: string, section: 'hooks' | 'guards'): HandlerEntry[] =>
    // Only a guard marked optional can be removed by when:; the validator refuses any other.
    list.filter((entry) => section === 'hooks' || !entry.optional || holds(scope, entry)).map((entry) => {
      if (!hasParamTemplate(entry.with)) return entry;
      const where = `${section}.${event} "${entry.handler}" with`;
      let rendered: Record<string, unknown>;
      try {
        rendered = render(entry.with, scope, AGENT_TEMPLATE_ROOTS) as Record<string, unknown>;
      } catch (error) {
        if (!(error instanceof TemplateError)) throw error;
        problems.push(`${where}: ${error.message}`);
        return entry;
      }
      const info = handlers && Object.hasOwn(handlers, entry.handler) ? handlers[entry.handler] : undefined;
      const validate = info ? handlerWithValidator(info) : undefined;
      if (validate && !validate(rendered)) {
        for (const e of validate.errors ?? []) problems.push(`${where}${e.instancePath}: ${e.message ?? 'is invalid'} (schema from handler "${entry.handler}")`);
      }
      return { ...entry, with: rendered };
    });
  const section = (byEvent: Record<string, HandlerEntry[]>, kind: 'hooks' | 'guards') =>
    Object.fromEntries(Object.entries(byEvent).map(([event, list]) => [event, entries(list, event, kind)]));

  const session: ResolvedAgent = {
    ...definition,
    prompt: text(definition.prompt, 'prompt'),
    tools,
    mcp,
    skills: definition.skills.filter((skill) => holds(scope, skill)),
    hooks: section(definition.hooks, 'hooks'),
    guards: section(definition.guards, 'guards'),
  };
  if (problems.length > 0) throw new ParamsError(problems);
  return session;
}
