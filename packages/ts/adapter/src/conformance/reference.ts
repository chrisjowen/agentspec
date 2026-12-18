import type { BoundTool, HarnessAdapter, HarnessTurn, SessionPlan, ToolCallGate } from '../adapter.ts';
import { assertSupported, type CapabilityMatrix } from '../capabilities.ts';
import type { CrewCapabilities } from '../crew/types.ts';
import { fileParts, textOf, type Part } from '../media.ts';
import { deniedMessage } from '../runtime.ts';
import { stepParts, type ScriptedModel } from './scripted.ts';

const native = (note: string) => ({ support: 'native' as const, note });
const none = (note: string) => ({ support: 'unsupported' as const, note });

/** The reference adapter's capabilities: everything but MCP, which it has no client for. */
export const referenceCapabilities: CapabilityMatrix = {
  prompt: native('Shown to the model as the system prompt.'),
  'model.prefer': native('Ignored: the scripted model answers.'),
  'model.reasoning': native('Ignored: the scripted model answers.'),
  'model.min_context': native('Ignored: the scripted model answers.'),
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
  extensions: native('Applied by the core.'),
  memory: native('Recall and remember tools and automatic recall, run by the core.'),
  knowledge: native('Search tools and automatic recall, run by the core.'),
  'sessions.resume': native('Seeded with the stored turns: the model is given them as prior messages.'),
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
  cost_reporting: false,
};

/**
 * Run the model/tool loop over a set of tools until the model answers. A call naming a
 * native sub-agent runs that sub-agent's own loop, its delegation reported to the crew.
 */
async function loop(model: ScriptedModel, plan: SessionPlan, tools: readonly BoundTool[], gate: ToolCallGate, input: readonly Part[] = []): Promise<HarnessTurn> {
  for (const file of fileParts(input)) model.sawMedia(file.media_type);
  for (let i = 0; i < 25; i++) {
    const step = model.next();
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
          const answer = (await loop(model, sub.plan, sub.plan.tools, sub.plan.gate)).text;
          const after = await sub.delegation.after(task, answer);
          result = after.text;
          isError = !after.allowed;
        }
      } else {
        try {
          parts = await tool!.invokeParts(call.args);
          result = textOf(parts);
        } catch (error) {
          result = `error: ${(error as Error).message}`;
          isError = true;
        }
      }
      const after = await gate.after(info, result, isError, parts);
      model.sawToolResult(after.allowed ? result : deniedMessage('after_tool_call', after.reason));
      if (after.allowed) for (const file of fileParts(parts)) model.sawMedia(file.media_type);
    }
  }
  throw new Error('too many model steps');
}

/**
 * A minimal in-memory harness: the smallest possible strategy, used to test the
 * shared runtime. It runs the model/tool loop itself over the bound tools.
 */
export function referenceAdapter(model: ScriptedModel): HarnessAdapter {
  return {
    id: 'reference',
    capabilities: referenceCapabilities,
    crew: referenceCrew,
    prepare(agent) {
      assertSupported('reference', agent, referenceCapabilities);
    },
    async createSession(plan) {
      model.sawSystemPrompt(plan.prompt);
      for (const skill of plan.skills) model.sawSkill(skill.name);
      // Native resume: the stored turns become the model's prior messages.
      for (const turn of plan.history) model.sawHistory(turn.input, turn.output);

      return {
        send: () => loop(model, plan, plan.tools, plan.gate),
        sendParts: (parts) => loop(model, plan, plan.tools, plan.gate, parts),
        async close() {},
      };
    },
  };
}
