import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { validateAgent, validateFile } from '../src/validate.ts';
import { agent, at, codes, tempDir } from './helpers.ts';

describe('core schema', () => {
  it('accepts the minimal agent', async () => {
    const result = await validateAgent(agent());
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.valid, true);
  });

  const invalid: [string, unknown, string, string][] = [
    ['a non-mapping document', ['spec'], 'schema', ''],
    ['a wrong spec version', agent({ spec: 'agent/v2' }), 'schema', '/spec'],
    ['a missing name', agent({ name: undefined }), 'schema', ''],
    ['an upper-case name', agent({ name: 'Reviewer' }), 'schema', '/name'],
    ['a non-semver version', agent({ version: '1.2' }), 'schema', '/version'],
    ['neither prompt nor prompt_ref', agent({ prompt: undefined }), 'prompt', ''],
    ['both prompt and prompt_ref', agent({ prompt_ref: 'prompts://acme/p@1' }), 'prompt', ''],
    ['an empty prompt', agent({ prompt: '' }), 'schema', '/prompt'],
    ['a provider in model', agent({ model: { prefer: ['claude-opus'], provider: 'anthropic' } }), 'schema', '/model/provider'],
    ['an api key in model', agent({ model: { api_key: 'x' } }), 'schema', '/model/api_key'],
    ['an unknown reasoning level', agent({ model: { reasoning: 'max' } }), 'schema', '/model/reasoning'],
    ['a malformed min_context', agent({ model: { min_context: '200 tokens' } }), 'schema', '/model/min_context'],
    ['a param that is not a schema', agent({ params: { repo: { type: 'strung' } } }), 'schema', '/params/repo/type'],
    ['a function tool without a description', agent({ tools: { t: { type: 'function' } } }), 'schema', '/tools/t'],
    ['a tool with an unknown type', agent({ tools: { t: { type: 'python', callable: 'a.b' } } }), 'schema', '/tools/t/type'],
    ['an agent tool without ref', agent({ tools: { t: { type: 'agent' } } }), 'schema', '/tools/t'],
    ['a use tool with other keys', agent({ tools: { t: { use: 'toolsets://a/b', type: 'function' } } }), 'schema', '/tools/t/type'],
    ['an mcp server with url and command', agent({ mcp: { s: { url: 'https://x.example', command: 'x' } } }), 'schema', '/mcp/s/command'],
    ['an mcp server with nothing', agent({ mcp: { s: { tools: ['a'] } } }), 'schema', '/mcp/s'],
    ['an mcp url that is not http', agent({ mcp: { s: { url: 'ftp://x.example' } } }), 'schema', '/mcp/s/url'],
    ['a hook entry with use', agent({ hooks: { before_turn: [{ use: 'guardsets://a/b' }] } }), 'schema', '/hooks/before_turn/0'],
    ['a guard entry without handler', agent({ guards: { before_turn: [{ with: {} }] } }), 'schema', '/guards/before_turn/0'],
    ['an unknown match key', agent({ guards: { before_turn: [{ handler: 'h', match: { path: '*' } }] } }), 'schema', '/guards/before_turn/0/match/path'],
    ['an unknown top-level key', agent({ promt: 'typo' }), 'unknown-key', '/promt'],
    ['an x- block', agent({ 'x-persona': { name: 'A' } }), 'unknown-key', '/x-persona'],
  ];
  for (const [name, doc, code, ptr] of invalid) {
    it(`rejects ${name}`, async () => {
      const result = await validateAgent(doc);
      assert.equal(result.valid, false);
      assert.ok(
        result.diagnostics.some((d) => d.code === code && d.pointer === ptr),
        `expected ${code} at "${ptr}", got ${JSON.stringify(result.diagnostics)}`,
      );
    });
  }

  it('suggests the core key for a typo', async () => {
    const result = await validateAgent(agent({ skils: [] }));
    assert.match(result.diagnostics[0]!.message, /did you mean "skills"/);
  });

  it('rejects an unknown event, suggesting the closest', async () => {
    const result = await validateAgent(agent({ hooks: { after_tool_cal: [{ handler: 'audit-log' }] } }));
    assert.deepEqual(at(result, 'unknown-event'), ['/hooks/after_tool_cal']);
    assert.match(result.diagnostics[0]!.message, /did you mean "after_tool_call"/);
  });
});

describe('validateFile', () => {
  it('reports YAML errors with positions', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nname: b\nprompt: hi\n' });
    const result = await validateFile(`${dir}/config.yaml`);
    assert.deepEqual(codes(result), ['yaml']);
    assert.equal(result.diagnostics[0]!.line, 3);
  });

  it('attaches the line of the offending node', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt: hi\nmodel:\n  reasoning: max\n' });
    const result = await validateFile(`${dir}/config.yaml`);
    assert.deepEqual(
      result.diagnostics.map((d) => [d.code, d.pointer, d.line]),
      [['schema', '/model/reasoning', 5]],
    );
  });

  it('resolves file: references from the config directory', async () => {
    const dir = tempDir({ 'config.yaml': 'spec: agent/v1\nname: a\nprompt_ref: file:./p.md\n', 'p.md': 'hi' });
    assert.deepEqual((await validateFile(`${dir}/config.yaml`)).diagnostics, []);
  });
});
