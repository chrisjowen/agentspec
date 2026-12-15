import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BindingError, createAgent } from '@agentspec/adapter';
import { ScriptedModel } from '@agentspec/adapter/conformance';
import type { SpawnOptions } from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ClaudeAgentSdkAdapter } from '../src/index.ts';
import { fakeClaudeCode } from '../src/testing.ts';

function agentFile(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentspec-claude-'));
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
});
