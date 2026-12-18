import type { ScriptedModel } from '@crewcompose/adapter/conformance';
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { mcpToolName, PiAdapter, type PiAdapterOptions } from './index.ts';

/**
 * A Pi adapter whose model is Pi's faux provider answering from a {@link ScriptedModel}:
 * the fake model backend used by the conformance suite and the examples' offline mode.
 * It records the media types of the images in the user messages and tool results it is shown.
 */
export function scriptedPiAdapter(script: ScriptedModel, options: PiAdapterOptions = {}): PiAdapter {
  const faux = fauxProvider({ provider: 'crewcompose-faux', models: [{ id: 'scripted', input: ['text', 'image'] }] });
  const seen = new Set<string>();
  const respond: FauxResponseFactory = (context) => {
    for (const message of context.messages) {
      if (message.role === 'system') {
        const sections = Object.values(message.sections ?? {}).filter((s): s is string => typeof s === 'string');
        const base = typeof message.content === 'string' ? message.content : message.content.map((c) => c.text).join('');
        script.sawSystemPrompt([base, ...sections].join('\n'));
      }
      if (message.role === 'toolResult' && !seen.has(message.toolCallId)) {
        seen.add(message.toolCallId);
        script.sawToolResult(message.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n'));
        for (const c of message.content) if (c.type === 'image') script.sawMedia(c.mimeType);
      }
      if (message.role === 'user' && typeof message.content !== 'string' && !seen.has(`user:${message.timestamp}`)) {
        seen.add(`user:${message.timestamp}`);
        for (const c of message.content) if (c.type === 'image') script.sawMedia(c.mimeType);
      }
    }
    faux.appendResponses([respond]);
    const step = script.next();
    if (step.tool_calls) {
      const calls = step.tool_calls.map((call) =>
        fauxToolCall(call.mcp !== undefined ? mcpToolName(call.mcp, call.name) : call.name, call.args as never, { id: script.id() }),
      );
      return fauxAssistantMessage(calls, { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage(step.text ?? '');
  };
  // The faux provider takes a response off its queue before it awaits, so concurrent sessions
  // (a parallel committee) each need one queued: keep several, each putting itself back.
  faux.setResponses(Array.from({ length: 8 }, () => respond));
  return new PiAdapter({
    model: faux.getModel(),
    modelRuntime: async () => {
      const runtime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
      runtime.registerNativeProvider(faux.provider);
      return runtime;
    },
    onNotice: () => {},
    // Scripted images are a few placeholder bytes, which Pi's resizer cannot decode.
    autoResizeImages: false,
    ...options,
  });
}
