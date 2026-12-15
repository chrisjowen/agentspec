import type { ScriptedModel } from '@agentspec/adapter/conformance';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { mcpToolName } from './index.ts';

/**
 * A LangChain chat model that answers from a {@link ScriptedModel}: the fake model
 * backend used by the conformance suite and the examples' offline mode. It records
 * the system prompt and every tool result it is shown.
 */
export class ScriptedChatModel extends BaseChatModel {
  readonly script: ScriptedModel;
  readonly #seen = new Set<string>();

  constructor(script: ScriptedModel) {
    super({});
    this.script = script;
  }

  _llmType(): string {
    return 'agentspec-scripted';
  }

  override bindTools(): this {
    return this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    for (const message of messages) {
      const type = message.getType();
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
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
          tool_calls: step.tool_calls.map((call) => ({
            name: call.mcp !== undefined ? mcpToolName(call.mcp, call.name) : call.name,
            args: call.args,
            id: this.script.id(),
            type: 'tool_call' as const,
          })),
        })
      : new AIMessage(step.text ?? '');
    return { generations: [{ text: step.text ?? '', message }] };
  }
}
