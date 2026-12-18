import { blockOf, type BoundTool, type HarnessAdapter, type PatternStrategy, type ResolvedCrew, type SubAgentPlan, type UnsupportedIssue } from '@crewcompose/adapter';

interface OrchestratorBlock {
  lead: string;
  delegates: string[];
  mode: 'auto' | 'native' | 'coordinated';
  maxDelegations?: number;
}

function orchestratorBlock(crew: ResolvedCrew): OrchestratorBlock {
  const block = blockOf(crew);
  const lead = String(block.lead);
  const out: OrchestratorBlock = {
    lead,
    delegates: Array.isArray(block.delegates) ? block.delegates.map(String) : crew.members.map((m) => m.name).filter((m) => m !== lead),
    mode: (block.mode as OrchestratorBlock['mode'] | undefined) ?? 'auto',
  };
  if (typeof block.max_delegations === 'number') out.maxDelegations = block.max_delegations;
  return out;
}

/** Why a local delegate cannot be a native sub-agent of the lead, or undefined when it can. */
export function nativeBlocker(crew: ResolvedCrew, lead: string, delegate: string, adapters: ReadonlyMap<string, HarnessAdapter>): string | undefined {
  const leadAdapter = adapters.get(lead);
  const adapter = adapters.get(delegate);
  const spec = crew.members.find((m) => m.name === delegate);
  if (!leadAdapter || !adapter || spec?.kind !== 'local') return 'it is a remote member';
  if (!leadAdapter.crew.native_subagents) return `the lead's harness (${leadAdapter.id}) has no native sub-agents`;
  if (adapter !== leadAdapter) return `it runs on a different harness (${adapter.id}) from the lead (${leadAdapter.id})`;
  if (spec.agent.mcp.length > 0) return 'it uses MCP servers, which native sub-agents do not carry';
  if (spec.agent.skills.length > 0) return 'it uses skills, which native sub-agents do not carry';
  if (spec.agent.memory.some((m) => m.read === 'auto' || m.write === 'auto')) return 'it has a memory source with read: auto or write: auto, which a native sub-agent cannot recall or extract';
  if (spec.agent.knowledge.some((k) => k.search === 'auto')) return 'it has a knowledge source with search: auto, which a native sub-agent cannot recall';
  const ownLimits = spec.agent.limits !== undefined || Object.keys(spec.overrides.limits ?? {}).length > 0;
  if (ownLimits && !leadAdapter.crew.delegate_usage_reporting) {
    return `it has its own limits, and the lead's harness (${leadAdapter.id}) cannot report a native sub-agent's own usage separately (delegate_usage_reporting); use orchestrator.mode: coordinated`;
  }
  return undefined;
}

/**
 * orchestrator@1: the lead plans and delegates. Local delegates the lead's harness can
 * run natively become its sub-agents (mode auto or native); every other delegate,
 * remote ones included, is a tool that sends a message through the coordinator.
 */
export const orchestrator: PatternStrategy = {
  id: 'orchestrator',
  major: 1,

  check(crew, members, { adapters }) {
    const block = orchestratorBlock(crew);
    const issues: UnsupportedIssue[] = [];
    const lead = members.find((m) => m.name === block.lead);
    if (lead?.kind === 'remote') issues.push({ part: 'crew.orchestrator', pointer: '/orchestrator/lead', message: `the lead "${block.lead}" must be a local member: it is given the delegate tools` });
    if (block.delegates.includes(block.lead)) issues.push({ part: 'crew.orchestrator', pointer: '/orchestrator/delegates', message: 'the lead cannot delegate to itself' });
    if (block.mode === 'native') {
      for (const name of block.delegates) {
        if (members.find((m) => m.name === name)?.kind !== 'local') continue;
        const blocker = nativeBlocker(crew, block.lead, name, adapters);
        if (blocker) issues.push({ part: 'crew.native_subagents', pointer: '/orchestrator/mode', message: `mode native, but delegate "${name}" cannot be a native sub-agent: ${blocker}` });
      }
    }
    return { requires: [], issues };
  },

  async run(context) {
    const block = orchestratorBlock(context.crew);
    const adapters = new Map(context.members.flatMap((m) => {
      const adapter = context.harness(m.name);
      return adapter ? [[m.name, adapter] as const] : [];
    }));
    let delegations = 0;
    const budget = () => {
      if (block.maxDelegations !== undefined && delegations >= block.maxDelegations) return `the lead's delegation limit (${block.maxDelegations}) is reached`;
      delegations++;
      return undefined;
    };
    const tools: BoundTool[] = [];
    const subagents: SubAgentPlan[] = [];
    for (const name of block.delegates) {
      const native = block.mode !== 'coordinated' && nativeBlocker(context.crew, block.lead, name, adapters) === undefined;
      if (native) subagents.push(context.nativeSubagent(block.lead, name, budget));
      else tools.push(context.delegateTool(block.lead, name, budget));
    }
    await context.start(block.lead, { tools, subagents });
    const reply = await context.send({ from: 'user', to: block.lead, content: context.input });
    return { status: 'ok', answer: reply.status === 'ok' ? reply.text : `[${block.lead}: ${reply.reason}]` };
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = orchestrator;
