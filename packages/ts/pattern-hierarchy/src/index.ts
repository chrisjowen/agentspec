import { blockOf, messageRefused, type BoundTool, type PatternStrategy, type ResolvedCrew, type UnsupportedIssue } from '@crewcompose/adapter';

interface HierarchyBlock {
  root: string;
  /** Each manager's reports, in declaration order. */
  managers: Map<string, string[]>;
  maxDepth: number;
  maxDelegations?: number;
}

function hierarchyBlock(crew: ResolvedCrew): HierarchyBlock {
  const block = blockOf(crew);
  const managers = new Map<string, string[]>();
  for (const entry of Array.isArray(block.managers) ? (block.managers as Record<string, unknown>[]) : []) {
    managers.set(String(entry.member), Array.isArray(entry.reports) ? entry.reports.map(String) : []);
  }
  const out: HierarchyBlock = { root: String(block.root), managers, maxDepth: typeof block.max_depth === 'number' ? block.max_depth : 3 };
  if (typeof block.max_delegations === 'number') out.maxDelegations = block.max_delegations;
  return out;
}

/**
 * The levels of delegation below the root (0 when the root has no reports), or a problem:
 * a member with two managers, a cycle, or a manager the root cannot reach.
 */
export function treeDepth(root: string, managers: ReadonlyMap<string, readonly string[]>): { depth: number } | { problem: string } {
  const manager = new Map<string, string>();
  for (const [boss, reports] of managers) {
    for (const report of reports) {
      if (manager.has(report)) return { problem: `"${report}" reports to both "${manager.get(report)}" and "${boss}"` };
      manager.set(report, boss);
    }
  }
  if (manager.has(root)) return { problem: `the root "${root}" reports to "${manager.get(root)}"` };
  let depth = 0;
  const seen = new Set<string>([root]);
  let level = [root];
  while (level.length > 0) {
    const next = level.flatMap((m) => managers.get(m) ?? []);
    for (const member of next) {
      if (seen.has(member)) return { problem: `"${member}" is its own manager, through the tree` };
      seen.add(member);
    }
    if (next.length > 0) depth++;
    level = next;
  }
  const unreachable = [...managers.keys()].find((m) => !seen.has(m));
  if (unreachable) return { problem: `the manager "${unreachable}" is not under the root "${root}"` };
  return { depth };
}

/**
 * hierarchy@1: hierarchical task decomposition. Every manager is given one delegate tool per
 * report (the coordinated path, so every delegation is a guarded, recorded message); the
 * user's input goes to the root, whose answer is the outcome.
 */
export const hierarchy: PatternStrategy = {
  id: 'hierarchy',
  major: 1,

  check(crew, members) {
    const block = hierarchyBlock(crew);
    const issues: UnsupportedIssue[] = [];
    const issue = (pointer: string, message: string) => issues.push({ part: 'crew.hierarchy', pointer, message });
    if (!block.managers.has(block.root)) issue('/hierarchy/root', `the root "${block.root}" must be one of the managers`);
    for (const name of block.managers.keys()) {
      if (members.find((m) => m.name === name)?.kind === 'remote') issue('/hierarchy/managers', `the manager "${name}" must be a local member: it is given the delegate tools`);
    }
    const tree = treeDepth(block.root, block.managers);
    if ('problem' in tree) issue('/hierarchy/managers', tree.problem);
    else if (tree.depth > block.maxDepth) issue('/hierarchy/max_depth', `the tree is ${tree.depth} levels deep, more than max_depth (${block.maxDepth})`);
    return { requires: [], issues };
  },

  async run(context) {
    const block = hierarchyBlock(context.crew);
    let delegations = 0;
    const budget = () => {
      if (block.maxDelegations !== undefined && delegations >= block.maxDelegations) return `the hierarchy's delegation limit (${block.maxDelegations}) is reached`;
      delegations++;
      return undefined;
    };
    // Every manager's session starts with its delegate tools before any message is sent.
    for (const [manager, reports] of block.managers) {
      const tools: BoundTool[] = reports.map((report) => context.delegateTool(manager, report, budget));
      await context.start(manager, { tools });
    }
    const reply = await context.send({ from: 'user', to: block.root, content: context.input });
    return { status: 'ok', answer: reply.status === 'ok' ? reply.text : messageRefused(block.root, reply) };
  },
};

/** The strategy this package provides, found by `createCrew` when the package is installed. */
export const pattern = hierarchy;
