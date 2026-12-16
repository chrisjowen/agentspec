import type { ScriptedModel } from '@agentspec/adapter/conformance';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { mcpToolName, TASK_TOOL } from './index.ts';

/** Tool results already reported, per script, so a bound copy of the model does not report them twice. */
const reported = new WeakMap<ScriptedModel, Set<string>>();

/**
 * A LangChain chat model that answers from a {@link ScriptedModel}: the fake model
 * backend used by the conformance suite and the examples' offline mode. It records
 * the system prompt and every tool result it is shown. A scripted call to a tool the
 * agent does not have, when it has deepagents' `task` tool, is a delegation to the
 * sub-agent of that name.
 */
export class ScriptedChatModel extends BaseChatModel {
  readonly script: ScriptedModel;
  readonly #seen: Set<string>;
  readonly #tools: ReadonlySet<string> | undefined;

  constructor(script: ScriptedModel, tools?: ReadonlySet<string>) {
    super({});
    this.script = script;
    this.#tools = tools;
    let seen = reported.get(script);
    if (!seen) reported.set(script, (seen = new Set()));
    this.#seen = seen;
  }

  _llmType(): string {
    return 'agentspec-scripted';
  }

  override bindTools(tools: readonly unknown[]): this {
    const names = new Set(tools.map((t) => (t as { name?: string; function?: { name?: string } }).name ?? (t as { function?: { name?: string } }).function?.name ?? ''));
    return new ScriptedChatModel(this.script, names) as this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    for (const message of messages) {
      const type = message.getType();
      const text =
        typeof message.content === 'string'
          ? message.content
          : Array.isArray(message.content) && message.content.every((block) => typeof block === 'object' && block !== null && 'text' in block)
            ? message.content.map((block) => String((block as { text: unknown }).text)).join('')
            : JSON.stringify(message.content);
      if (type === 'system') this.script.sawSystemPrompt(text);
      if (type === 'tool') {
        const id = (message as unknown as { tool_call_id: string }).tool_call_id;
        if (!this.#seen.has(id)) {
          this.#seen.add(id);
          this.script.sawToolResult(text);
        }
      }
    }
    const step = this.script.next();
    const message = step.tool_calls
      ? new AIMessage({
          content: '',
          tool_calls: step.tool_calls.map((call) => {
            const delegate = call.mcp === undefined && this.#tools !== undefined && !this.#tools.has(call.name) && this.#tools.has(TASK_TOOL);
            return {
              name: call.mcp !== undefined ? mcpToolName(call.mcp, call.name) : delegate ? TASK_TOOL : call.name,
              args: delegate ? { description: String(call.args.prompt ?? ''), subagent_type: call.name } : call.args,
              id: this.script.id(),
              type: 'tool_call' as const,
            };
          }),
        })
      : new AIMessage(step.text ?? '');
    return { generations: [{ text: step.text ?? '', message }] };
  }
}
