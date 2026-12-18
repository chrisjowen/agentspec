import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { validateAgent, validateDocument } from '../src/validate.ts';
import { agent, at, PKG, ROOT, tempDir } from './helpers.ts';

const github = { url: 'https://mcp.example.com/github', headers: { Authorization: 'Bearer ${secret:GITHUB_TOKEN}' } };
const refund = { type: 'function', description: 'Refund an order.' };

describe('declared secrets', () => {
  it('derives the set from placeholders when the file declares none', async () => {
    const result = await validateAgent(agent({ mcp: { github } }));
    assert.equal(result.valid, true);
    assert.deepEqual(result.declarations, { declared: false, secrets: { GITHUB_TOKEN: { optional: false, users: ['mcp.github'] } }, environment: {} });
  });

  it('accepts a complete declaration, with users out of sight named in used_by', async () => {
    const result = await validateAgent(
      agent({
        mcp: { github },
        tools: { refund_order: refund },
        secrets: {
          GITHUB_TOKEN: { description: 'Reads issues.' },
          STRIPE_API_KEY: { description: 'Issues refunds.', used_by: ['tools.refund_order'] },
          SENTRY_DSN: { description: 'Error reporting.', optional: true, used_by: ['tools.refund_order'] },
        },
      }),
    );
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.declarations?.secrets, {
      GITHUB_TOKEN: { optional: false, users: ['mcp.github'] },
      STRIPE_API_KEY: { optional: false, users: ['tools.refund_order'], usedBy: ['tools.refund_order'] },
      SENTRY_DSN: { optional: true, users: ['tools.refund_order'], usedBy: ['tools.refund_order'] },
    });
  });

  it('rejects a placeholder the declaration leaves out', async () => {
    const result = await validateAgent(agent({ mcp: { github }, secrets: { OTHER: { description: 'x', used_by: ['mcp.github'] } } }));
    assert.deepEqual(at(result, 'undeclared-secret'), ['/mcp/github/headers/Authorization']);
  });

  it('rejects a declared secret nothing uses', async () => {
    const result = await validateAgent(agent({ secrets: { LONELY: { description: 'Nobody needs me.' } } }));
    assert.deepEqual(at(result, 'unused-secret'), ['/secrets/LONELY']);
  });

  it('rejects used_by that names a missing part, or leaves out a part that uses it', async () => {
    const result = await validateAgent(
      agent({ mcp: { github }, secrets: { GITHUB_TOKEN: { description: 'x', used_by: ['tools.nope'] } } }),
    );
    assert.deepEqual(at(result, 'used-by').sort(), ['/secrets/GITHUB_TOKEN/used_by', '/secrets/GITHUB_TOKEN/used_by/0']);
  });

  it("requires the secrets a catalogued handler needs", async () => {
    const handlers = { 'audit-log': { kinds: ['hook' as const], secrets: ['SENTRY_DSN'] } };
    const doc = agent({ hooks: { after_tool_call: [{ handler: 'audit-log' }] }, secrets: {} });
    const missing = await validateAgent(doc, { handlers });
    assert.deepEqual(at(missing, 'undeclared-secret'), ['/hooks/after_tool_call/0/handler']);
    const declared = await validateAgent({ ...doc, secrets: { SENTRY_DSN: { description: 'x', optional: true } } }, { handlers });
    assert.deepEqual(declared.diagnostics, []);
    assert.deepEqual(declared.declarations?.secrets.SENTRY_DSN, { optional: true, users: ['handlers.audit-log'] });
  });
});

describe('environment', () => {
  it('reads ${env:NAME} where secrets may appear, once declared', async () => {
    const doc = agent({
      mcp: { docs: { command: 'npx', env: { AWS_REGION: '${env:AWS_REGION}' } } },
      environment: { AWS_REGION: { description: 'Docs bucket region.', default: 'eu-west-1' } },
    });
    const result = await validateAgent(doc);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.declarations?.environment, { AWS_REGION: { default: 'eu-west-1', users: ['mcp.docs'] } });
  });

  it('rejects an undeclared ${env:NAME}', async () => {
    const result = await validateAgent(agent({ mcp: { docs: { command: 'npx', env: { REGION: '${env:AWS_REGION}' } } } }));
    assert.deepEqual(at(result, 'undeclared-environment'), ['/mcp/docs/env/REGION']);
  });

  it('never lets a credential come from ${env:NAME}', async () => {
    const result = await validateAgent(
      agent({ mcp: { docs: { command: 'npx', env: { API_TOKEN: '${env:TOKEN}' } } }, environment: { TOKEN: { description: 'x' } } }),
    );
    assert.deepEqual(at(result, 'invalid-secret-placeholder'), ['/mcp/docs/env/API_TOKEN']);
  });
});

describe('crew secrets', () => {
  it("checks a crew/v2 file's declaration against its commands", async () => {
    const result = await validateDocument({
      spec: 'crew/v2',
      name: 'c',
      pattern: 'file:./missing',
      commands: { pr: { run: 'gh', env: { GH_TOKEN: '${secret:GH_TOKEN}' } } },
      workflows: { ship: { stages: [{ id: 'pr', do: 'command:pr' }] } },
      secrets: { GH_TOKEN: { description: 'Opens pull requests.' } },
    });
    assert.deepEqual(result.declarations?.secrets, { GH_TOKEN: { optional: false, users: ['commands.pr'] } });
    assert.deepEqual(at(result, 'undeclared-secret'), []);
    assert.deepEqual(at(result, 'unused-secret'), []);
  });
});

describe('crewcompose secrets', () => {
  it("prints a crew's effective set: its own and its members'", () => {
    const dir = tempDir({
      'crew.yaml': [
        'spec: crew/v1',
        'name: c',
        'pattern: committee@1',
        'members:',
        '  lead: { agent: file:./lead.yaml }',
        '  far: { remote: { protocol: http, url: https://far.example, auth: { bearer: "${secret:FAR_TOKEN}" } } }',
        'committee: { vote: { options: [yes, no] } }',
      ].join('\n'),
      'lead.yaml': [
        'spec: agent/v1',
        'name: lead',
        'prompt: Lead.',
        'mcp:',
        '  github: { url: https://mcp.example.com/github, headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" } }',
        'secrets:',
        '  GITHUB_TOKEN: { description: Reads issues. }',
      ].join('\n'),
    });
    const run = spawnSync(process.execPath, [join(PKG, 'src/cli.ts'), 'secrets', join(dir, 'crew.yaml'), '--registry', 'registry', '--default-registry', 'crewcompose'], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /FAR_TOKEN {2}required {2}used by members\.far/);
    assert.match(run.stdout, /GITHUB_TOKEN {2}required {2}used by members\.lead > mcp\.github/);
    assert.match(run.stdout, /note: secrets are undeclared/);
  });
});

describe('crewcompose validate', () => {
  it('says when a file does not declare its secrets', () => {
    const dir = tempDir({
      'config.yaml': 'spec: agent/v1\nname: a\nprompt: a\nmcp: { gh: { url: https://mcp.example.com, headers: { Authorization: "Bearer ${secret:GH_TOKEN}" } } }\n',
    });
    const run = spawnSync(process.execPath, [join(PKG, 'src/cli.ts'), 'validate', join(dir, 'config.yaml')], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout);
    assert.match(run.stdout, /note: .*config\.yaml does not declare its secrets; derived from its placeholders: GH_TOKEN/);
  });
});
