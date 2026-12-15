import type { HarnessAdapter } from '../src/adapter.ts';
import { assertSupported, type CapabilityMatrix } from '../src/capabilities.ts';
import type { ScriptedModel } from '../src/conformance/index.ts';
import { deniedMessage } from '../src/runtime.ts';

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
};

/**
 * A minimal in-memory harness: the smallest possible strategy, used to test the
 * shared runtime. It runs the model/tool loop itself over the bound tools.
 */
export function referenceAdapter(model: ScriptedModel): HarnessAdapter {
  return {
    id: 'reference',
    capabilities: referenceCapabilities,
    prepare(agent) {
      assertSupported('reference', agent, referenceCapabilities);
    },
    async createSession(plan) {
      model.sawSystemPrompt(plan.prompt);
      for (const skill of plan.skills) model.sawSkill(skill.name);
      return {
        async send() {
          for (let i = 0; i < 25; i++) {
            const step = model.next();
            if (!step.tool_calls) return { text: step.text ?? '' };
            for (const call of step.tool_calls) {
              const tool = plan.tools.find((t) => t.name === call.name);
              if (!tool) {
                model.sawToolResult(`unknown tool ${call.name}`);
                continue;
              }
              const info = { harnessName: call.name, tool: call.name, args: call.args };
              const before = await plan.gate.before(info);
              if (!before.allowed) {
                model.sawToolResult(deniedMessage('before_tool_call', before.reason));
                continue;
              }
              let result: string;
              let isError = false;
              try {
                result = await tool.invoke(call.args);
              } catch (error) {
                result = `error: ${(error as Error).message}`;
                isError = true;
              }
              const after = await plan.gate.after(info, result, isError);
              model.sawToolResult(after.allowed ? result : deniedMessage('after_tool_call', after.reason));
            }
          }
          throw new Error('too many model steps');
        },
        async close() {},
      };
    },
  };
}
