import type { BoundTool, HarnessAdapter, HarnessTurn, SessionPlan, ToolCallGate } from '../adapter.ts';
import { assertSupported, type CapabilityMatrix } from '../capabilities.ts';
import type { TranscriptItem } from '../context.ts';
import type { CrewCapabilities } from '../crew/types.ts';
import { checkFallback, ModelError, type Serves } from '../fallback.ts';
import { LimitExceededError } from '../limits.ts';
import { fileParts, textOf, type Part } from '../media.ts';
import { deniedMessage } from '../runtime.ts';
import { stepParts, type ScriptedModel, type ScriptStep } from './scripted.ts';

const native = (note: string) => ({ support: 'native' as const, note });
const none = (note: string) => ({ support: 'unsupported' as const, note });

/** The reference adapter's capabilities: everything but MCP, which it has no client for. */
export const referenceCapabilities: CapabilityMatrix = {
  prompt: native('Shown to the model as the system prompt.'),
  'model.prefer': native('Ignored: the scripted model answers.'),
  'model.reasoning': native('Ignored: the scripted model answers.'),
  'model.min_context': native('Ignored: the scripted model answers.'),
  'model.fallback': native("Switches between the scenario's model families when a scripted call fails."),
  'model.context': native('Applied to the history before every scripted call.'),
  params: native('Validated by the core.'),
  'tools.function': native('Called in the loop.'),
  'tools.toolset': native('Expanded by the core.'),
  'tools.agent': native('Bound by the core.'),
  'tools.remote': native('Bound by the core.'),
  'mcp.local': none('The reference harness has no MCP client.'),
  'mcp.remote': none('The reference harness has no MCP client.'),
  'mcp.registered': none('The reference harness has no MCP client.'),
  'mcp.tool_allowlist': none('The reference harness has no MCP client.'),
  skills: native('Listed by name to the model.'),
  'events.session': native('Run by the core.'),
  'events.turn': native('Run by the core.'),
  'events.tool': native('Gated in the loop.'),
  'events.response': native('Run by the core.'),
  'events.extension': native('Dispatched by the host.'),
  'guards.ask': native('Resolved by the approver.'),
  'limits.steps': native('Counted before every scripted call.'),
  'limits.tokens': native('Each scripted call reports its usage.'),
  extensions: native('Applied by the core.'),
  memory: native('Recall and remember tools and automatic recall, run by the core.'),
  knowledge: native('Search tools and automatic recall, run by the core.'),
  'sessions.resume': native('Seeded with the stored turns: the model is given them as prior messages.'),
  'workspace.fs': { support: 'emulated', note: "The core's workspace guard checks every tool call's path arguments." },
  'workspace.network': { support: 'emulated', note: "The core's workspace guard checks every tool call's URL arguments." },
  'output.json': { support: 'emulated', note: 'The core\'s `respond` tool, called in the loop.' },
  'output.ui': { support: 'emulated', note: 'The core\'s `respond` tool, called in the loop.' },
  'io.input.image': native('Shown to the scripted model as a file part.'),
  'io.input.audio': native('Shown to the scripted model as a file part.'),
  'io.input.video': native('Shown to the scripted model as a file part.'),
  'io.input.file': native('Shown to the scripted model as a file part.'),
  'io.output.image': native('Returned from the script as a file part.'),
  'io.output.audio': native('Returned from the script as a file part.'),
  'io.output.video': native('Returned from the script as a file part.'),
  'io.output.file': native('Returned from the script as a file part.'),
};

/** The reference harness runs crew delegates as its own sub-agents, so the core's native path is tested too. */
export const referenceCrew: CrewCapabilities = {
  native_subagents: true,
  parallel_sessions: true,
  structured_output: true,
  streaming: false,
  cost_reporting: true,
  delegate_usage_reporting: true,
};

/** Whether the scenario's model families (all, when it names none) can serve a fallback candidate. */
function servesFrom(model: ScriptedModel): Serves {
  return (candidate) => {
    if (!model.families) return true;
    const family = model.families[candidate.family];
    if (!family) return false;
    if (candidate.minContext !== undefined && (family.context_window ?? Number.POSITIVE_INFINITY) < candidate.minContext) return false;
    return !(candidate.tools && family.tools === false);
  };
}

/** One session's state: its history (for the context policy), the tokens the last call reported and the turn's cost. */
interface Conversation {
  history: TranscriptItem[];
  turn: number;
  tokens: number;
  costUsd: number;
}

/** One scripted model call, under the session's context policy, limits and fallback. */
async function call(model: ScriptedModel, plan: SessionPlan, convo: Conversation, serves: Serves, signal?: AbortSignal): Promise<ScriptStep> {
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    const current = plan.fallback.current;
    const window = current !== undefined ? model.families?.[current]?.context_window : undefined;
    try {
      if (plan.context) {
        const before = convo.history;
        convo.history = await plan.context.apply(convo.history, convo.tokens, window, async () => (await answer(model, plan, convo)).text ?? '');
        // What the next call sends is reported by that call; until then the history is under the threshold.
        if (convo.history !== before) convo.tokens = 0;
      }
      model.sawContext(convo.history.map((item) => item.text));
      const step = await answer(model, plan, convo);
      if (step.error) throw new ModelError(step.error);
      plan.fallback.succeeded();
      return step;
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      const decision = await plan.fallback.failed(error, serves);
      if (decision.action === 'fail') throw decision.error;
      // A switch to a larger window starts from what the new model would be sent.
      if (decision.action === 'switch' && error.errorClass === 'context_exceeded') convo.tokens = 0;
    }
  }
}

/** Count the step, take the next scripted answer and report its usage. */
async function answer(model: ScriptedModel, plan: SessionPlan, convo: Conversation): Promise<ScriptStep> {
  await plan.limits.step();
  const step = model.next();
  if (step.usage) {
    plan.limits.usage({ inputTokens: step.usage.input, outputTokens: step.usage.output, costUsd: step.usage.cost_usd });
    if (step.usage.input !== undefined) convo.tokens = step.usage.input;
    convo.costUsd += step.usage.cost_usd ?? 0;
  }
  return step;
}

/**
 * Run the model/tool loop over a set of tools until the model answers. A call naming a
 * native sub-agent runs that sub-agent's own loop, its delegation reported to the crew.
 */
async function loop(
  model: ScriptedModel,
  plan: SessionPlan,
  tools: readonly BoundTool[],
  gate: ToolCallGate,
  convo: Conversation,
  serves: Serves,
  signal?: AbortSignal,
  input: readonly Part[] = [],
): Promise<HarnessTurn> {
  for (const file of fileParts(input)) model.sawMedia(file.media_type);
  for (let i = 0; i < 25; i++) {
    const step = await call(model, plan, convo, serves, signal);
    if (!step.tool_calls) {
      const parts = stepParts(step);
      return step.parts ? { text: textOf(parts), parts } : { text: step.text ?? '' };
    }
    for (const call of step.tool_calls) {
      const sub = plan.subagents.find((s) => s.name === call.name);
      const tool = tools.find((t) => t.name === call.name && (call.mcp === undefined || t.mcp === call.mcp));
      const mcp = tool?.mcp ?? call.mcp;
      const info = { harnessName: call.name, tool: call.name, args: call.args, ...(mcp !== undefined ? { mcp } : {}) };
      if (!sub && !tool) {
        model.sawToolResult(`unknown tool ${call.name}`);
        continue;
      }
      const before = await gate.before(info);
      if (!before.allowed) {
        model.sawToolResult(deniedMessage('before_tool_call', before.reason));
        continue;
      }
      let result: string;
      let parts: Part[] = [];
      let isError = false;
      if (sub) {
        const task = String(call.args.prompt ?? '');
        const delegation = await sub.delegation.before(task);
        if (!delegation.allowed) {
          result = delegation.reason ?? 'denied';
          isError = true;
        } else {
          model.sawSystemPrompt(sub.plan.prompt);
          const subConvo = newConversation();
          try {
            const answer = (await loop(model, sub.plan, sub.plan.tools, sub.plan.gate, subConvo, servesFrom(model), signal)).text;
            const after = await sub.delegation.after(task, answer);
            result = after.text;
            isError = !after.allowed;
          } catch (error) {
            // A limit ends the delegate's turn, not the lead's: the lead is told why.
            if (!(error instanceof LimitExceededError)) throw error;
            result = `[${sub.name}: ${error.message}]`;
            isError = true;
          } finally {
            // The lead's own turn cost includes what its native delegates spent (§7.5).
            convo.costUsd += subConvo.costUsd;
          }
        }
      } else {
        try {
          parts = await tool!.invokeParts(call.args, plan.limits.signal);
          result = textOf(parts);
        } catch (error) {
          result = `error: ${(error as Error).message}`;
          isError = true;
        }
      }
      const after = await gate.after(info, result, isError, parts);
      const seen = after.allowed ? result : deniedMessage('after_tool_call', after.reason);
      model.sawToolResult(seen);
      if (after.allowed) for (const file of fileParts(parts)) model.sawMedia(file.media_type);
      convo.history.push({ kind: 'tool', tool: call.name, text: seen, turn: convo.turn });
    }
  }
  throw new Error('too many model steps');
}

const newConversation = (): Conversation => ({ history: [], turn: 0, tokens: 0, costUsd: 0 });

/**
 * A minimal in-memory harness: the smallest possible strategy, used to test the
 * shared runtime. It runs the model/tool loop itself over the bound tools.
 */
export function referenceAdapter(model: ScriptedModel): HarnessAdapter {
  const serves = servesFrom(model);
  return {
    id: 'reference',
    capabilities: referenceCapabilities,
    crew: referenceCrew,
    prepare(agent) {
      assertSupported('reference', agent, referenceCapabilities);
      checkFallback('reference', agent.model, agent.tools.length > 0, serves);
    },
    async createSession(plan) {
      model.sawSystemPrompt(plan.prompt);
      for (const skill of plan.skills) model.sawSkill(skill.name);
      const first = plan.model?.prefer.find((family) => serves({ family, tools: false }));
      if (first) plan.fallback.current = first;
      const convo = newConversation();
      // Native resume: the stored turns become the model's prior messages.
      for (const past of plan.history) {
        model.sawHistory(past.input, past.output);
        convo.turn++;
        convo.history.push({ kind: 'user', text: past.input, turn: convo.turn }, { kind: 'assistant', text: past.output, turn: convo.turn });
      }
      const turn = async (input: string, signal: AbortSignal | undefined, parts: readonly Part[] = []): Promise<HarnessTurn> => {
        convo.turn++;
        convo.costUsd = 0;
        convo.history.push({ kind: 'user', text: input, turn: convo.turn });
        const answer = await loop(model, plan, plan.tools, plan.gate, convo, serves, signal, parts);
        convo.history.push({ kind: 'assistant', text: answer.text, turn: convo.turn });
        return { ...answer, ...(convo.costUsd > 0 ? { costUsd: convo.costUsd } : {}) };
      };
      return {
        send: (input, options) => turn(input, options?.signal),
        sendParts: (parts, options) => turn(textOf(parts), options?.signal, parts),
        async close() {},
      };
    },
  };
}
