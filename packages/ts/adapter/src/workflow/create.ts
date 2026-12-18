import { overrideWorkspaceIssues, overrideWorkspaceNotices } from '../capabilities.ts';
import { BindingError, UnsupportedFeatureError, type UnsupportedIssue } from '../errors.ts';
import { HandlerRegistry } from '../handlers.ts';
import { agentBlocks, bindInstrumentation, composeObservers, resolveInstrumentation } from '../instrumentation.ts';
import { envSecrets } from '../runtime.ts';
import { importPatternPackage, patternPackage } from '../crew/registry.ts';
import type { Agent } from '../runtime.ts';
import type { WorkspaceSpec } from '../types.ts';
import { unannotatedCommandParams } from '../workspace.ts';
import { bindAgent } from './agents.ts';
import { loadCrewV2 } from './load.ts';
import type { AgentContext, CrewPatternRunner, WorkflowCrewOptions, WorkflowPatternStrategy } from './options.ts';
import { WorkflowCrew } from './runtime.ts';
import { MemoryStateStore } from './state.ts';
import type { CommandSpec, ResolvedCrewV2 } from './types.ts';
import { assertCrewPreflight } from '../preflight.ts';
import { crewWideNeeds, needsFor } from './preflight.ts';

/**
 * Every command exposed to a member or template's `commands:` whose params the workspace
 * guard cannot check, split into issues (the boundary requires it) and notices (it does not).
 * No workspace at all (`boundaries` empty) means nothing for the guard to hold a command to.
 */
function commandWorkspaceGaps(
  commandNames: readonly string[],
  commands: Record<string, CommandSpec>,
  boundaries: readonly WorkspaceSpec[],
  pointerBase: string,
): { issues: UnsupportedIssue[]; notices: UnsupportedIssue[] } {
  if (boundaries.length === 0) return { issues: [], notices: [] };
  const entries: UnsupportedIssue[] = [];
  for (const name of commandNames) {
    const command = commands[name];
    if (!command) continue;
    for (const param of unannotatedCommandParams(command.params)) {
      entries.push({
        part: 'workspace.fs',
        pointer: `${pointerBase}/${name}/params/${param}`,
        message: `command "${name}" param "${param}" is not annotated with format: path or format: uri, so a required workspace cannot enforce it`,
      });
    }
  }
  const required = boundaries.some((b) => b.enforce === 'required');
  return required ? { issues: entries, notices: [] } : { issues: [], notices: entries.map((e) => ({ ...e, message: `not enforced: ${e.message}` })) };
}

/** The crew pattern an installed pattern package provides (its `workflowPattern` export), if any. */
async function installedWorkflowPattern(id: string, major: number): Promise<CrewPatternRunner | undefined> {
  const found = (await importPatternPackage(id))?.workflowPattern as WorkflowPatternStrategy | undefined;
  return found?.id === id && found.major === major ? found.run : undefined;
}

/**
 * Load (if given a path), validate and bind a crew/v2 crew. Fails before anything runs if the
 * file is invalid, an agent cannot be bound, a gate needs a person and no human channel is
 * given, the pattern has no runner, or the crew asks for durable state on a store that is not.
 */
export async function createWorkflowCrew(source: string | ResolvedCrewV2, options: WorkflowCrewOptions): Promise<WorkflowCrew> {
  const handlers = options.handlers ?? new HandlerRegistry();
  const crew = typeof source === 'string' ? await loadCrewV2(source, { registry: options.registry, handlers: handlers.catalog(), lock: options.lock }) : source;
  const store = options.store ?? new MemoryStateStore();
  if (crew.durable && !store.durable) throw new BindingError(`crew "${crew.name}" asks for durable state, and the store given is not durable`);
  if (crew.session?.durable && !options.sessions?.durable) throw new BindingError(`crew "${crew.name}" asks for durable agent sessions (session.durable: true), and no durable session store is given`);
  const major = Number(crew.pattern.version.split('.')[0]);
  const runner = options.patterns?.[`${crew.pattern.id}@${major}`] ?? (await installedWorkflowPattern(crew.pattern.id, major));
  if (!runner) throw new BindingError(`no runner is registered for crew pattern ${crew.pattern.ref}; install ${patternPackage(crew.pattern.id)} or register one in patterns`);
  const needsHuman = Object.values(crew.workflows).some((w) => Object.values(w.gates).some((g) => g.by.includes('human')));
  if (needsHuman && !options.human) throw new BindingError(`crew "${crew.name}" has gates a person decides (by: human), and no human channel is given`);
  for (const workflow of Object.values(crew.workflows)) {
    for (const gate of Object.values(workflow.gates)) {
      for (const decider of gate.by) {
        if (decider.startsWith('handler:') && !handlers.getGate(decider.slice('handler:'.length))) {
          throw new BindingError(`gate "${gate.name}" of workflow "${workflow.name}" names gate handler "${decider.slice(8)}", which is not registered`);
        }
      }
    }
  }
  if (crew.members.some((m) => m.kind === 'remote')) throw new BindingError(`crew "${crew.name}": remote members are not supported by this runtime's crew/v2 workflows yet`);
  const allBlocks = [
    ...crew.members.flatMap((m) => (m.kind === 'local' ? agentBlocks(m.agent) : [])),
    ...crew.templates.flatMap((t) => agentBlocks(t.agent)),
  ];
  const instrumentation = await resolveInstrumentation(options.instrumentation, allBlocks);
  const crewTarget = { kind: 'crew' as const, name: crew.name, blocks: Object.assign({}, ...allBlocks), ...(crew.lock ? { lock: crew.lock } : {}), secrets: options.secrets ?? envSecrets };
  const bound = { ...options, handlers, instrumentation };
  // Pre-flight: the crew-wide secrets and every member's and template's, all missing ones at once. Commands' are per instance.
  const agentsOf = [...crew.members.flatMap((m) => (m.kind === 'local' ? [{ name: m.name, agent: m.agent }] : [])), ...crew.templates];
  assertCrewPreflight({ name: crew.name, secretsDeclared: crew.secretsDeclared, ...crewWideNeeds(crew) }, agentsOf, needsFor(options));
  // Bind every member and template once now, so an agent its harness cannot carry fails here, before anything runs.
  const agents = new Map<string, Agent>();
  const adapterFor = (context: AgentContext) => (typeof bound.adapter === 'function' ? bound.adapter(context) : bound.adapter);
  // A member's own workspace is checked by Agent.bind; a crew/v2 override's cannot be, since Agent.bind never sees it.
  const issues: UnsupportedIssue[] = [];
  const notices: UnsupportedIssue[] = [];
  for (const member of crew.members) {
    if (member.kind !== 'local') continue;
    const context: AgentContext = { kind: 'member', name: member.name, key: '', workflow: '', agent: member.agent };
    const agent = await bindAgent(member.agent, context, bound, crew.session?.retention);
    agents.set(`agent:${member.name}`, agent);
    notices.push(...agent.notices.map((notice) => ({ ...notice, pointer: `/members/${member.name}${notice.pointer}` })));
    if (member.overrides.workspace) {
      issues.push(
        ...overrideWorkspaceIssues(member.agent.mcp, member.overrides.workspace, adapterFor(context).capabilities).map((issue) => ({
          ...issue,
          pointer: `/members/${member.name}/overrides/workspace`,
        })),
      );
      notices.push(
        ...overrideWorkspaceNotices(member.agent.mcp, member.overrides.workspace, adapterFor(context).capabilities).map((notice) => ({
          ...notice,
          pointer: `/members/${member.name}/overrides/workspace`,
        })),
      );
    }
    const memberBoundaries = [...(member.agent.workspace ? [member.agent.workspace] : []), ...(member.overrides.workspace ? [member.overrides.workspace] : [])];
    const memberGaps = commandWorkspaceGaps(crew.memberCommands[member.name] ?? [], crew.commands, memberBoundaries, `/members/${member.name}/commands`);
    issues.push(...memberGaps.issues);
    notices.push(...memberGaps.notices);
  }
  for (const template of crew.templates) {
    const context: AgentContext = { kind: 'template', name: template.name, key: '', workflow: '', agent: template.agent };
    const agent = await bindAgent(template.agent, context, bound, crew.session?.retention);
    agents.set(`template:${template.name}`, agent);
    notices.push(...agent.notices.map((notice) => ({ ...notice, pointer: `/templates/${template.name}${notice.pointer}` })));
    if (template.workspace) {
      issues.push(
        ...overrideWorkspaceIssues(template.agent.mcp, template.workspace, adapterFor(context).capabilities).map((issue) => ({
          ...issue,
          pointer: `/templates/${template.name}/workspace`,
        })),
      );
      notices.push(
        ...overrideWorkspaceNotices(template.agent.mcp, template.workspace, adapterFor(context).capabilities).map((notice) => ({
          ...notice,
          pointer: `/templates/${template.name}/workspace`,
        })),
      );
    }
    const templateBoundaries = [...(template.agent.workspace ? [template.agent.workspace] : []), ...(template.workspace ? [template.workspace] : [])];
    const templateGaps = commandWorkspaceGaps(template.commands, crew.commands, templateBoundaries, `/templates/${template.name}/commands`);
    issues.push(...templateGaps.issues);
    notices.push(...templateGaps.notices);
  }
  if (issues.length > 0) throw new UnsupportedFeatureError(`crew "${crew.name}"`, issues);
  // Agents get the instrumentation itself; the crew's own events go to its crew observer.
  const crewObserve = composeObservers(options.observe, bindInstrumentation(instrumentation, crewTarget));
  return new WorkflowCrew(crew, bound, store, runner, agents, crewObserve, notices);
}
