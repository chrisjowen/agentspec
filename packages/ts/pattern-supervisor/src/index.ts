import { lookup, render, renderText, summarise, type CrewPatternRunner, type Scope, type WorkflowPatternStrategy } from '@crewcompose/adapter';

/** supervisor@1: run the intake, start the dispatch workflow for each new item, up to `limits.max_in_flight`. */
export const supervisor: CrewPatternRunner = async (context) => {
  const block = context.crew.block as {
    intake: { do: string; with?: Record<string, unknown>; items?: string };
    dispatch: { start: string; key: string; input?: Record<string, unknown> };
  };
  const scope: Scope = { params: context.params, trigger: context.trigger };
  const [kind, target] = block.intake.do.split(':') as ['command' | 'workflow', string];
  const value = await context.runStep({ kind, target, ...(block.intake.with ? { with: block.intake.with } : {}) }, scope);
  const found = block.intake.items ? lookup(value, block.intake.items) : value;
  // CLIs that print a table often print a sentence instead when it is empty: that is no work.
  const items = Array.isArray(found) ? found : [];
  if (!Array.isArray(found)) context.log('intake_not_a_list', { do: block.intake.do, value: summarise(found) });
  const workflow = block.dispatch.start.slice('workflow:'.length);
  const known = new Set((await context.instances()).filter((r) => r.workflow === workflow).map((r) => r.key));
  const max = context.crew.limits.maxInFlight ?? Number.POSITIVE_INFINITY;
  let started = 0;
  for (const item of items) {
    const itemScope = { item, params: context.params };
    const key = renderText(block.dispatch.key, itemScope);
    if (known.has(key)) continue;
    if (context.active() >= max) {
      context.log('dispatch_deferred', { workflow, key, reason: `max_in_flight ${max} reached` });
      break;
    }
    const input = block.dispatch.input ? render(block.dispatch.input, itemScope) : { item };
    if (await context.start(workflow, input, { key, trigger: context.trigger })) started += 1;
    known.add(key);
  }
  context.log('intake', { items: items.length, started });
};

/** The crew/v2 pattern this package provides, found by `createWorkflowCrew` when the package is installed. */
export const workflowPattern: WorkflowPatternStrategy = { id: 'supervisor', major: 1, run: supervisor };
