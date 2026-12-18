import { urlHost } from 'crewcompose';
import type { BoundTool, ToolCallGate, ToolCallInfo, ToolImplementation } from './adapter.ts';
import { MediaError } from './errors.ts';
import type { SessionMeter } from './limits.ts';
import { checkParts, decodeBase64, fetchParts, fileParts, isParts, mediaOf, textOf, type MediaFetcher, type Part, type PartInfo } from './media.ts';
import type { Policy } from './policy.ts';
import { connectRemote, type RemoteOptions } from './remote.ts';
import type { FunctionToolSpec, IoSpec, JsonSchema, RemoteSpec, ToolSpec } from './types.ts';
import { argumentsOf, type CallTargets, type ToolArguments, type WorkspaceGuard } from './workspace.ts';

/** Text a tool result is sent to the model as. */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  return JSON.stringify(value);
}

/** The message a model receives in place of a denied call or withheld result. */
export function deniedMessage(event: 'before_tool_call' | 'after_tool_call', reason: string | undefined): string {
  return event === 'before_tool_call'
    ? `Tool call denied: ${reason ?? 'denied by policy'}`
    : `Tool result withheld: ${reason ?? 'denied by policy'}`;
}

/** What a session's tools are bound with. */
export interface ToolBinding {
  agent: string;
  sessionId: string;
  params: Record<string, unknown>;
  io: IoSpec;
  implementations: Record<string, ToolImplementation>;
  /** Run a sub-agent tool in a fresh session; `signal` aborts it (the harness's, or a wall-clock limit). */
  runSubAgent(name: string, prompt: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Part[]>;
  /** The session's limits (§7.5): a wall-clock trip cancels every kind of call. */
  limits?: SessionMeter | undefined;
  /** Remote agent specs with their secrets filled, by tool name. */
  remotes: Map<string, RemoteSpec>;
  remote?: RemoteOptions | undefined;
  fetchMedia?: MediaFetcher | undefined;
  /** Stand-ins for tools by name, function, agent or remote alike, used instead of the implementation, sub-agent or remote agent (eval doubles). */
  doubles?: Record<string, ToolImplementation> | undefined;
  /** The secrets and environment values a function tool may see (least exposure, agent/v1 §10.3). */
  exposure?: ((tool: FunctionToolSpec) => { secrets: Record<string, string>; environment: Record<string, string> }) | undefined;
  /** Remote agent tools the workspace's network allow-list leaves out, by name, with what the model is told instead. */
  blocked?: ReadonlyMap<string, string> | undefined;
}

/**
 * A bound tool from what it runs. Every file part of its result is checked against the
 * agent's `io.input` (the model reads tool results); a refused part makes the call fail,
 * so the model is told rather than silently losing it.
 */
export function boundTool(
  spec: { name: string; description: string; parameters: JsonSchema; kind: BoundTool['kind']; mcp?: string },
  run: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<Part[]>,
  io: IoSpec,
  fetchMedia: MediaFetcher | undefined,
): BoundTool {
  const where = `tool "${spec.name}" result (io.input)`;
  const invokeParts = async (args: Record<string, unknown>, signal?: AbortSignal): Promise<Part[]> => {
    const parts = await fetchParts(await run(args, signal), fetchMedia, where);
    const problems = checkParts({ ...io.input, text: true }, parts, where);
    if (problems.length > 0) throw new MediaError(problems);
    return parts;
  };
  return {
    ...spec,
    invokeParts,
    async invoke(args, signal) {
      const parts = await invokeParts(args, signal);
      if (fileParts(parts).length > 0) throw new MediaError([`tool "${spec.name}" returned media; this harness must call invokeParts to carry it`]);
      return textOf(parts);
    },
  };
}

/** A tool whose result is always text, as a {@link BoundTool}. */
export function textTool(tool: Omit<BoundTool, 'invokeParts'>): BoundTool {
  return { ...tool, invokeParts: async (args, signal) => [{ type: 'text', text: await tool.invoke(args, signal) }] };
}

const asParts = (value: unknown): Part[] => (isParts(value) ? value : [{ type: 'text', text: toText(value) }]);

/** Bind an agent's tools to their implementations: function tools, sub-agents and remote agents. */
export function bindTools(tools: readonly ToolSpec[], binding: ToolBinding): BoundTool[] {
  // A wall-clock limit cancels a call as well as the harness's own signal.
  const cancel = (signal: AbortSignal | undefined): AbortSignal | undefined => {
    const limit = binding.limits?.signal;
    if (!limit) return signal;
    return signal ? AbortSignal.any([signal, limit]) : limit;
  };
  return tools.map((tool): BoundTool => {
    const double = binding.doubles?.[tool.name];
    if (tool.kind === 'function' || double) {
      const impl = double ?? binding.implementations[tool.name]!;
      const context = { sessionId: binding.sessionId, agent: binding.agent, params: binding.params, ...(tool.kind === 'function' ? binding.exposure?.(tool) : {}) };
      const parameters =
        tool.kind === 'function' ? tool.parameters : { type: 'object' as const, properties: { prompt: { type: 'string', description: 'The task.' } }, required: ['prompt'] };
      return boundTool(
        {
          name: tool.name,
          description: tool.description,
          parameters,
          kind: tool.kind === 'function' ? 'function' : 'agent',
          ...(tool.kind === 'function' && tool.mcp !== undefined ? { mcp: tool.mcp } : {}),
        },
        async (args, signal) => asParts(await impl(args, { ...context, signal: cancel(signal) })),
        binding.io,
        binding.fetchMedia,
      );
    }
    if (tool.kind === 'remote') {
      const spec = binding.remotes.get(tool.name)!;
      return boundTool(
        {
          name: tool.name,
          description: tool.description,
          kind: 'agent',
          parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'The task for the remote agent.' } }, required: ['prompt'] },
        },
        async (args, signal) => {
          const refused = binding.blocked?.get(tool.name);
          if (refused !== undefined) return [{ type: 'text', text: refused }];
          // Each call is a fresh conversation with the remote agent, like a sub-agent tool.
          const connection = await connectRemote(spec, binding.remote);
          try {
            const reply = await connection.send(String(args.prompt ?? ''), { signal: cancel(signal) });
            const parts = reply.parts ?? [{ type: 'text' as const, text: reply.text }];
            // A remote agent's structured output is its tool result, as JSON, with any files it returned.
            return reply.output !== undefined ? [{ type: 'text', text: JSON.stringify(reply.output) }, ...fileParts(parts)] : parts;
          } finally {
            await connection.close();
          }
        },
        binding.io,
        binding.fetchMedia,
      );
    }
    const subParams = Object.keys(tool.agent.params).length > 0;
    return boundTool(
      {
        name: tool.name,
        description: tool.description,
        kind: 'agent',
        parameters: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'The task for the sub-agent.' },
            ...(subParams ? { params: { type: 'object', properties: tool.agent.params } } : {}),
          },
          required: ['prompt'],
        },
      },
      (args, signal) => binding.runSubAgent(tool.name, String(args.prompt ?? ''), (args.params as Record<string, unknown> | undefined) ?? {}, cancel(signal)),
      binding.io,
      binding.fetchMedia,
    );
  });
}

/** The file arguments of a call: top-level properties declared with `contentMediaType` and `contentEncoding: base64`. */
export function fileArguments(parameters: JsonSchema | undefined, args: Record<string, unknown>): PartInfo[] {
  const properties = (parameters?.properties ?? {}) as Record<string, JsonSchema>;
  const files: PartInfo[] = [];
  for (const [name, schema] of Object.entries(properties)) {
    const value = args[name];
    if (typeof schema.contentMediaType !== 'string' || schema.contentEncoding !== 'base64' || typeof value !== 'string') continue;
    const size = decodeBase64(value)?.byteLength;
    files.push({ type: 'file', media_type: schema.contentMediaType, ...(size !== undefined ? { size } : {}), name });
  }
  return files;
}

/**
 * Report tool calls to the session's guards and hooks, with the file parts each call carries.
 * The workspace guard runs first, as a runtime layer: it reads the call's path and URL arguments
 * (from a function tool's `format: path` and `format: uri` parameters, or the harness's
 * description of a built-in) and its denial is final (agent/v1 §6.6).
 */
export function toolGate(
  policy: Policy,
  tools: readonly BoundTool[],
  limits?: SessionMeter,
  workspace?: WorkspaceGuard,
  builtins: Record<string, ToolArguments> = {},
): ToolCallGate {
  const own = new Map(tools.map((t) => [t.name, argumentsOf(t.parameters)]));
  const describe = (call: ToolCallInfo) => (call.mcp === undefined ? own.get(call.tool) : undefined) ?? builtins[call.harnessName] ?? builtins[call.tool];
  const targetsOf = (call: ToolCallInfo): CallTargets => workspace?.targets(call.args, describe(call)) ?? { paths: [], urls: [] };
  const subject = (call: ToolCallInfo, targets: CallTargets) => ({
    tool: call.tool,
    ...(call.mcp !== undefined ? { mcp: call.mcp } : {}),
    paths: targets.paths.filter((p) => !p.outside).map(({ path, access }) => ({ path, access })),
    hosts: targets.urls.flatMap((url) => urlHost(url)?.host ?? []),
  });
  return {
    async before(call) {
      // Limits come before the agent's guards (§7.5): a refused call never reaches them.
      const refused = await limits?.toolCall();
      if (refused !== undefined) return { allowed: false, reason: refused };
      const declared = call.mcp === undefined ? tools.find((t) => t.name === call.tool) : undefined;
      const files = fileArguments(declared?.parameters, call.args);
      const media = files.length > 0 ? { media: files.map((f) => f.media_type) } : {};
      const targets = targetsOf(call);
      const runtime = { name: 'workspace', decision: workspace?.check(call.tool, targets, describe(call)) };
      const d = await policy.evaluate('before_tool_call', { args: call.args, ...(files.length > 0 ? { parts: files } : {}) }, { ...subject(call, targets), ...media }, runtime);
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
    async after(call, result, isError, parts) {
      const media = mediaOf(parts ?? []);
      const d = await policy.evaluate('after_tool_call', { args: call.args, result, isError, ...media.data }, { ...subject(call, targetsOf(call)), ...(media.media ? { media: media.media } : {}) });
      return d.verdict === 'allow' ? { allowed: true } : { allowed: false, reason: d.reason ?? 'denied' };
    },
  };
}
