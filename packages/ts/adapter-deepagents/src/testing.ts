import { stepParts, type ScriptedModel } from '@crewcompose/adapter/conformance';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { mcpToolName, TASK_TOOL } from './index.ts';
import { MEDIA_BLOCKS, toBlocks, type Block } from './media.ts';

/** Tool results and user messages already reported, per script, so a bound copy of the model does not report them twice. */
const reported = new WeakMap<ScriptedModel, Set<string>>();

/**
 * A LangChain chat model that answers from a {@link ScriptedModel}: the fake model
 * backend used by the conformance suite and the examples' offline mode. It records
 * the system prompt, every tool result and the media types of the standard media blocks
 * it is shown, and answers a scripted step with parts as an AI message of content
 * blocks. A scripted call to a tool the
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
    return 'crewcompose-scripted';
  }

  override bindTools(tools: readonly unknown[]): this {
    const names = new Set(tools.map((t) => (t as { name?: string; function?: { name?: string } }).name ?? (t as { function?: { name?: string } }).function?.name ?? ''));
    return new ScriptedChatModel(this.script, names) as this;
  }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    for (const message of messages) {
      const type = message.getType();
      const blocks = message.contentBlocks as unknown as Block[];
      const media = blocks.filter((block) => MEDIA_BLOCKS.has(block.type));
      const text =
        typeof message.content === 'string'
          ? message.content
          : media.length > 0
            ? blocks.flatMap((block) => (block.type === 'text' ? [String(block.text)] : [])).join('\n')
            : Array.isArray(message.content) && message.content.every((block) => typeof block === 'object' && block !== null && 'text' in block)
              ? message.content.map((block) => String((block as { text: unknown }).text)).join('')
              : JSON.stringify(message.content);
      if (type === 'system') this.script.sawSystemPrompt(text);
      const id = type === 'tool' ? (message as unknown as { tool_call_id: string }).tool_call_id : type === 'human' ? message.id : undefined;
      if (id === undefined || this.#seen.has(id)) continue;
      this.#seen.add(id);
      if (type === 'tool') this.script.sawToolResult(text);
      for (const block of media) this.script.sawMedia(String(block.mimeType));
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
      : step.parts
        ? new AIMessage({ content: toBlocks(stepParts(step)) as never })
        : new AIMessage(step.text ?? '');
    return { generations: [{ text: step.text ?? '', message }] };
  }
}
