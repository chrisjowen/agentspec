import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent, createCrew, HandlerRegistry, MediaError } from '@crewcompose/adapter';
import { CONFORMANCE_DIR, ScriptedModel } from '@crewcompose/adapter/conformance';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { DirectoryRegistry } from 'crewcompose';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ClaudeAgentSdkAdapter } from '../src/index.ts';
import { CRASH_TOOL, fakeClaudeCode, scriptedClaudeAdapter } from '../src/testing.ts';

const REGISTRY_DIR = resolve(CONFORMANCE_DIR, '../registry');

function agentFile(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'crewcompose-claude-'));
  mkdirSync(join(dir, 'skills/house-style'), { recursive: true });
  writeFileSync(join(dir, 'skills/house-style/SKILL.md'), '---\nname: house-style\ndescription: Style.\n---\nShort sentences.\n');
  writeFileSync(join(dir, 'config.yaml'), yaml);
  return join(dir, 'config.yaml');
}

describe('Claude Agent SDK options', () => {
  it('maps model preferences, reasoning, isolation and skills onto the CLI launch', async () => {
    const script = new ScriptedModel();
    script.push([{ text: 'ok' }]);
    const launches: SpawnOptions[] = [];
    const fake = fakeClaudeCode(script);
    const adapter = new ClaudeAgentSdkAdapter({
      pathToClaudeCodeExecutable: '/fake/claude',
      spawnClaudeCodeProcess: (options) => {
        launches.push(options);
        return fake(options);
      },
    });
    const path = agentFile('spec: agent/v1\nname: a\nprompt: Be brief.\nmodel: { prefer: [gpt-5, claude-opus], reasoning: high }\nskills: ["file:./skills/house-style"]\n');
    const agent = await createAgent(path, { adapter });
    const result = await agent.run('hi');
    assert.equal(result.status, 'ok');
    const args = launches[0]!.args;
    assert.ok(args.includes('--model=opus'), args.join(' '));
    assert.ok(args.includes('--effort=high'), args.join(' '));
    assert.ok(args.includes('--tools='), 'no built-in tools by default');
    assert.ok(args.includes('--setting-sources='), 'user and project settings stay out');
    assert.ok(args.some((a) => a.startsWith('--plugin-dir=')), 'skills ship as a plugin');
    assert.ok(script.skills.has('house-style'));
  });

  it('refuses agents whose preferred models are not Claude models', async () => {
    const path = agentFile('spec: agent/v1\nname: a\nprompt: Be brief.\nmodel: { prefer: [gpt-5] }\n');
    await assert.rejects(createAgent(path, { adapter: new ClaudeAgentSdkAdapter() }), BindingError);
  });

  it('threads a genuine tool crash into after_tool_call as isError, via PostToolUseFailure', async () => {
    const script = new ScriptedModel();
    script.push([{ tool_calls: [{ name: CRASH_TOOL, args: { message: 'boom' } }] }, { text: 'done' }]);
    const seenErrors: unknown[] = [];
    const handlers = new HandlerRegistry()
      .hook('record-error', (event) => {
        seenErrors.push(event.data.isError);
      })
      .guard('deny-on', (_event, config) => ({ verdict: 'deny', reason: String(config.reason) }));
    const adapter = scriptedClaudeAdapter(script);
    const path = agentFile(
      'spec: agent/v1\nname: a\nprompt: Use tools.\nguards:\n  after_tool_call: [{ handler: deny-on, with: { reason: crashed tools are denied } }]\nhooks:\n  after_tool_call: [{ handler: record-error }]\n',
    );
    const agent = await createAgent(path, { adapter, handlers });
    const result = await agent.run('go');
    assert.equal(result.status, 'ok');
    assert.deepEqual(seenErrors, [true]);
    assert.ok(script.seen.some((text) => text.includes('crashed tools are denied')), script.seen.join('\n'));
  });

  it('sends PDF and text files as document blocks the model is shown', async () => {
    const script = new ScriptedModel();
    script.push([{ text: 'read' }]);
    const path = agentFile('spec: agent/v1\nname: a\nprompt: Read.\nio: { input: { file: { types: [application/pdf, text/*] } } }\n');
    const agent = await createAgent(path, { adapter: scriptedClaudeAdapter(script) });
    const result = await agent.run([
      { type: 'text', text: 'read these' },
      { type: 'file', media_type: 'application/pdf', data: new Uint8Array([0x25, 0x50, 0x44, 0x46]), name: 'policy.pdf' },
      { type: 'file', media_type: 'text/markdown', data: new TextEncoder().encode('# Notes') },
    ]);
    assert.equal(result.status, 'ok');
    assert.deepEqual(script.media, ['application/pdf', 'text/plain']);
  });

  it('refuses an image type Claude does not take before sending the turn', async () => {
    const script = new ScriptedModel();
    const path = agentFile('spec: agent/v1\nname: a\nprompt: Look.\nio: { input: { image: true } }\n');
    const agent = await createAgent(path, { adapter: scriptedClaudeAdapter(script) });
    await assert.rejects(agent.run([{ type: 'file', media_type: 'image/bmp', data: new Uint8Array([0x42, 0x4d]) }]), MediaError);
    assert.equal(script.calls, 0);
  });

  it('fails a tool call whose result has a file other than an image, so the model is told', async () => {
    const script = new ScriptedModel();
    script.push([{ tool_calls: [{ name: 'report', args: {} }] }, { text: 'no report' }]);
    const path = agentFile('spec: agent/v1\nname: a\nprompt: Report.\nio: { input: { file: true } }\ntools:\n  report: { type: function, description: Make a report. }\n');
    const tools = { report: () => [{ type: 'file' as const, media_type: 'application/pdf', data: new Uint8Array([0x25, 0x50]) }] };
    const agent = await createAgent(path, { adapter: scriptedClaudeAdapter(script), tools });
    assert.equal((await agent.run('report')).status, 'ok');
    assert.ok(script.seen.some((text) => text.includes('carries only')), script.seen.join('\n'));
    assert.deepEqual(script.media, []);
  });

  it('refuses an MCP image the agent\'s io.input does not accept, and tells the model', async () => {
    const script = new ScriptedModel();
    script.push([{ tool_calls: [{ name: 'snapshot', mcp: 'fixture', args: {} }] }, { text: 'no image' }]);
    const results: unknown[] = [];
    const handlers = new HandlerRegistry().hook('record', (event) => {
      results.push(event.data.isError);
    });
    const path = agentFile(`spec: agent/v1\nname: a\nprompt: Snap.\nmcp:\n  fixture: { command: node, args: [${JSON.stringify(join(CONFORMANCE_DIR, 'fixtures', 'mcp-server.mjs'))}] }\nhooks: { after_tool_call: [{ handler: record }] }\n`);
    const agent = await createAgent(path, { adapter: scriptedClaudeAdapter(script), handlers });
    assert.equal((await agent.run('snap')).status, 'ok');
    assert.ok(script.seen.some((text) => text.includes('io.input')), script.seen.join('\n'));
    assert.deepEqual(script.media, []);
    assert.deepEqual(results, [true]);
  });

  it("checks a crew delegate's own tool result against the delegate's own io.input, not the lead's", async () => {
    // The lead carries no images; the delegate it runs as a native sub-agent does. The delegate's own
    // tool returns one: it must reach the delegate's model, not be wrongly refused against the lead's io.
    const script = new ScriptedModel();
    script.push([
      { tool_calls: [{ name: 'snapper', args: { prompt: 'take a photo' } }] },
      { tool_calls: [{ name: 'snap', args: {} }] },
      { text: 'here is the photo' },
      { text: 'final answer' },
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'crewcompose-claude-crew-'));
    mkdirSync(join(dir, 'agents'));
    writeFileSync(join(dir, 'agents/lead.yaml'), 'spec: agent/v1\nname: lead\ndescription: Leads.\nprompt: You are the lead.\n');
    writeFileSync(
      join(dir, 'agents/snapper.yaml'),
      'spec: agent/v1\nname: snapper\ndescription: Takes photos.\nprompt: You are the snapper.\n' +
        'io: { input: { image: true } }\ntools:\n  snap: { type: function, description: Take a photo. }\n',
    );
    writeFileSync(
      join(dir, 'crew.yaml'),
      'spec: crew/v1\nname: delegate-io-crew\npattern: orchestrator@1\n' +
        'members:\n  lead: { agent: file:./agents/lead.yaml }\n  snapper: { agent: file:./agents/snapper.yaml }\n' +
        'orchestrator: { lead: lead }\n',
    );
    const tools = { snap: () => [{ type: 'file' as const, media_type: 'image/png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), name: 'x.png' }] };
    const crew = await createCrew(join(dir, 'crew.yaml'), {
      adapter: scriptedClaudeAdapter(script),
      tools,
      registry: new DirectoryRegistry(REGISTRY_DIR, { defaultRegistry: 'crewcompose' }),
    });
    try {
      const result = await crew.run('take a photo of the office');
      assert.equal(result.status, 'ok');
      assert.ok(script.media.includes('image/png'), script.media.join(', '));
      assert.ok(!script.seen.some((text) => text.includes('does not accept')), script.seen.join('\n'));
    } finally {
      await crew.close();
    }
  });
});
