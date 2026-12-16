/**
 * An in-process stand-in for the Claude Code CLI that the Agent SDK drives over
 * stream-json, for offline tests. It answers the SDK's control protocol
 * (initialize, mcp_status), plays a {@link ScriptedModel} as the model, runs the
 * SDK's PreToolUse/PostToolUse hook callbacks, calls in-process (`sdk`) MCP tools
 * through the SDK and local stdio MCP servers itself, and records what the model saw.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { ScriptedModel } from '@agentspec/adapter/conformance';
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgentSdkAdapter, type ClaudeAgentSdkAdapterOptions } from './index.ts';

type Json = Record<string, any>;

/** A tool name the fake CLI treats as a genuine execution crash (PostToolUseFailure), not a graceful tool error. */
export const CRASH_TOOL = '__crash__';

interface HookMatcherPayload {
  matcher?: string;
  hookCallbackIds: string[];
}

/** A minimal newline-delimited JSON-RPC MCP client for local stdio servers. */
class StdioMcp {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, (message: Json) => void>();
  #id = 0;

  constructor(config: Json) {
    this.#child = spawn(config.command, config.args ?? [], { env: { ...process.env, ...config.env }, stdio: 'pipe' });
    createInterface({ input: this.#child.stdout }).on('line', (line) => {
      try {
        const message = JSON.parse(line) as Json;
        this.#pending.get(message.id)?.(message);
      } catch {
        // not JSON-RPC
      }
    });
  }

  request(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.#id;
    return new Promise((resolve) => {
      this.#pending.set(id, resolve);
      this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  close(): void {
    this.#child.kill();
  }
}

const textOf = (content: unknown): string =>
  Array.isArray(content) ? content.map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n') : typeof content === 'string' ? content : JSON.stringify(content);

/** Spawns a fake CLI per query; every one of them answers from the same script. */
export function fakeClaudeCode(script: ScriptedModel): (options: SpawnOptions) => SpawnedProcess {
  return (spawnOptions) => {
    const pluginDirs = spawnOptions.args.filter((a) => a.startsWith('--plugin-dir=')).map((a) => a.slice('--plugin-dir='.length));
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const events = new EventEmitter();
    let exitCode: number | null = null;
    let killed = false;
    const send = (message: Json) => stdout.write(`${JSON.stringify(message)}\n`);
    const waiting = new Map<string, (response: Json) => void>();
    let requests = 0;
    const request = (body: Json): Promise<Json> => {
      const id = `fake_${++requests}`;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        send({ type: 'control_request', request_id: id, request: body });
      });
    };

    const sdkServers = new Map<string, string[]>();
    const external = new Map<string, { client: StdioMcp; tools: string[] }>();
    const hooks: Record<string, HookMatcherPayload[]> = {};
    const sessionId = `fake-session-${Math.random().toString(36).slice(2)}`;
    let rpc = 0;

    const mcpCall = async (server: string, method: string, params: Json = {}): Promise<Json> => {
      const response = await request({ subtype: 'mcp_message', server_name: server, message: { jsonrpc: '2.0', id: ++rpc, method, params } });
      return (response.mcp_response ?? {}) as Json;
    };

    const setup = async (body: Json) => {
      Object.assign(hooks, body.hooks ?? {});
      for (const prompt of [body.systemPrompt].flat()) if (typeof prompt === 'string') script.sawSystemPrompt(prompt);
      for (const dir of [...pluginDirs, ...(body.plugins ?? []).map((p: Json) => p.path)]) {
        try {
          for (const entry of readdirSync(join(dir, 'skills'))) script.sawSkill(entry);
        } catch {
          // no skills directory
        }
      }
      for (const name of body.sdkMcpServers ?? []) {
        await mcpCall(name, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
        const list = await mcpCall(name, 'tools/list');
        sdkServers.set(name, (list.result?.tools ?? []).map((t: Json) => t.name));
      }
      for (const [name, config] of Object.entries((body.mcpServers ?? {}) as Record<string, Json>)) {
        if (config.type !== undefined && config.type !== 'stdio') continue;
        const client = new StdioMcp(config);
        await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } });
        const list = await client.request('tools/list');
        external.set(name, { client, tools: (list.result?.tools ?? []).map((t: Json) => t.name) });
      }
    };

    const allTools = () => [
      ...[...sdkServers].flatMap(([s, tools]) => tools.map((t) => `mcp__${s}__${t}`)),
      ...[...external].flatMap(([s, { tools }]) => tools.map((t) => `mcp__${s}__${t}`)),
    ];

    const runHooks = async (event: string, toolName: string, input: Json, toolUseId: string): Promise<Json[]> => {
      const outputs: Json[] = [];
      for (const matcher of hooks[event] ?? []) {
        if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test(toolName)) continue;
        for (const callbackId of matcher.hookCallbackIds) {
          const output = await request({ subtype: 'hook_callback', callback_id: callbackId, tool_use_id: toolUseId, input: { hook_event_name: event, session_id: sessionId, tool_name: toolName, tool_use_id: toolUseId, ...input } });
          outputs.push(output);
        }
      }
      return outputs;
    };

    const callTool = async (name: string, args: Json): Promise<{ content: Json[]; isError: boolean }> => {
      const match = /^mcp__(.+?)__(.+)$/.exec(name);
      if (match) {
        const [, server = '', tool = ''] = match;
        if (sdkServers.get(server)?.includes(tool)) {
          const response = await mcpCall(server, 'tools/call', { name: tool, arguments: args });
          return { content: response.result?.content ?? [{ type: 'text', text: JSON.stringify(response.error) }], isError: response.result?.isError === true || !!response.error };
        }
        const ext = external.get(server);
        if (ext?.tools.includes(tool)) {
          const response = await ext.client.request('tools/call', { name: tool, arguments: args });
          return { content: response.result?.content ?? [], isError: response.result?.isError === true };
        }
      }
      return { content: [{ type: 'text', text: `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>` }], isError: true };
    };

    const turn = async () => {
      send({ type: 'system', subtype: 'init', session_id: sessionId, uuid: `${sessionId}-init`, tools: allTools(), mcp_servers: [], model: 'fake', cwd: process.cwd(), permissionMode: 'default', skills: [], slash_commands: [] });
      for (let i = 0; i < 25; i++) {
        const step = script.next();
        if (!step.tool_calls) {
          const text = step.text ?? '';
          send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, uuid: `${sessionId}-a${i}`, message: { role: 'assistant', content: [{ type: 'text', text }] } });
          send({ type: 'result', subtype: 'success', result: text, is_error: false, num_turns: i + 1, duration_ms: 0, duration_api_ms: 0, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [], session_id: sessionId, uuid: `${sessionId}-r${i}` });
          return;
        }
        const harnessName = (c: { name: string; mcp?: string }) => {
          if (c.mcp !== undefined) return `mcp__${c.mcp}__${c.name}`;
          const server = [...sdkServers].find(([, tools]) => tools.includes(c.name))?.[0];
          return server !== undefined ? `mcp__${server}__${c.name}` : c.name;
        };
        const calls = step.tool_calls.map((c) => ({ id: script.id(), name: harnessName(c), input: c.args }));
        send({ type: 'assistant', session_id: sessionId, parent_tool_use_id: null, uuid: `${sessionId}-t${i}`, message: { role: 'assistant', content: calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })) } });
        const results: Json[] = [];
        for (const call of calls) {
          let text: string;
          let isError = false;
          const pre = await runHooks('PreToolUse', call.name, { tool_input: call.input }, call.id);
          const denied = pre.map((o) => o.hookSpecificOutput).find((o) => o?.permissionDecision === 'deny');
          if (denied) {
            text = denied.permissionDecisionReason ?? 'denied';
            isError = true;
          } else if (call.name === CRASH_TOOL) {
            const message = typeof call.input.message === 'string' ? call.input.message : 'tool crashed';
            const post = await runHooks('PostToolUseFailure', call.name, { tool_input: call.input, error: message }, call.id);
            text = message;
            isError = true;
            for (const output of post) {
              const context = output.hookSpecificOutput?.additionalContext;
              if (typeof context === 'string') text = `${text}\n${context}`;
            }
          } else {
            const result = await callTool(call.name, call.input);
            text = textOf(result.content);
            isError = result.isError;
            const post = await runHooks('PostToolUse', call.name, { tool_input: call.input, tool_response: { content: result.content, isError: result.isError } }, call.id);
            for (const output of post) {
              const replaced = output.hookSpecificOutput?.updatedMCPToolOutput ?? output.hookSpecificOutput?.updatedToolOutput;
              if (replaced !== undefined) text = textOf(replaced);
            }
          }
          script.sawToolResult(text);
          results.push({ type: 'tool_result', tool_use_id: call.id, content: text, is_error: isError });
        }
        send({ type: 'user', session_id: sessionId, parent_tool_use_id: null, uuid: `${sessionId}-u${i}`, message: { role: 'user', content: results } });
      }
      send({ type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['too many turns'], num_turns: 25, session_id: sessionId, uuid: `${sessionId}-max` });
    };

    const exit = (code: number) => {
      if (exitCode !== null) return;
      exitCode = code;
      for (const { client } of external.values()) client.close();
      stdout.end();
      setImmediate(() => events.emit('exit', code, null));
    };

    let chain = Promise.resolve();
    createInterface({ input: stdin }).on('line', (line) => {
      if (line.trim() === '') return;
      const message = JSON.parse(line) as Json;
      if (message.type === 'control_response') {
        const id = message.response?.request_id;
        waiting.get(id)?.(message.response?.response ?? {});
        waiting.delete(id);
        return;
      }
      chain = chain.then(async () => {
        if (message.type === 'control_request') {
          const body = message.request as Json;
          let response: Json = {};
          if (body.subtype === 'initialize') {
            await setup(body);
            response = {
              commands: [],
              agents: [],
              output_style: 'default',
              available_output_styles: ['default'],
              models: [],
              account: {},
              hooks_applied: true,
              hook_on_failure_supported: true,
              mcp_servers_applied: true,
              settings_applied: true,
              disallowed_tools_applied: true,
              additional_directories_applied: true,
              plugins_applied: true,
            };
          } else if (body.subtype === 'mcp_status') {
            response = {
              mcpServers: [
                ...[...sdkServers].map(([name, tools]) => ({ name, status: 'connected', tools: tools.map((t) => ({ name: t })) })),
                ...[...external].map(([name, { tools }]) => ({ name, status: 'connected', tools: tools.map((t) => ({ name: t })) })),
              ],
            };
          }
          send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
        } else if (message.type === 'user') {
          await turn();
        }
      });
    });
    stdin.on('end', () => void chain.then(() => exit(0)));

    const proc = Object.assign(events, {
      stdin,
      stdout,
      get killed() {
        return killed;
      },
      get exitCode() {
        return exitCode;
      },
      kill() {
        killed = true;
        exit(143);
        return true;
      },
    });
    return proc as unknown as SpawnedProcess;
  };
}

/** A Claude Agent SDK adapter wired to the fake CLI, answering from the script. */
export function scriptedClaudeAdapter(script: ScriptedModel, options: ClaudeAgentSdkAdapterOptions = {}): ClaudeAgentSdkAdapter {
  return new ClaudeAgentSdkAdapter({
    pathToClaudeCodeExecutable: '/fake/claude',
    spawnClaudeCodeProcess: fakeClaudeCode(script),
    ...options,
  });
}
