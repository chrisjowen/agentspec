import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createAgent, defaultInstrumentation, type HarnessAdapter } from '@crewcompose/adapter';
import { createLock, parseYaml, serializeLock } from 'crewcompose';
import { mlops, MlopsInstrumentation, wandbExporter, type RunRecord } from '../src/index.ts';
import { fakeFetch, harness, registry, tempDir, type Request } from './helpers.ts';

const sha256 = (text: string) => `sha256-${createHash('sha256').update(text).digest('hex')}`;
const PROMPT = 'You review pull requests.\n';

function agentFile(block: string): string {
  return `spec: agent/v1
name: reviewer
version: 2.1.0
extensions: [mlops@1]
prompt_ref: file:./prompt.md
model: { prefer: [claude-opus], reasoning: high }
params:
  repo: { type: string }
mlops:
${block}
`;
}

/** Write the agent and its lock, as `crewcompose lock` would. */
async function locked(block: string): Promise<string> {
  const dir = tempDir({ 'config.yaml': agentFile(block), 'prompt.md': PROMPT });
  const doc = parseYaml(readFileSync(join(dir, 'config.yaml'), 'utf8')).value;
  const { lock } = await createLock(doc, { baseDir: dir, registry });
  writeFileSync(join(dir, 'config.lock'), serializeLock(lock!));
  return join(dir, 'config.yaml');
}

const SCRIPT = [{ text: 'Looks good to me.' }];

/** Run one session and return its id. */
async function runOnce(path: string, instrumentation: MlopsInstrumentation, adapter: HarnessAdapter = harness(SCRIPT), secrets: Record<string, string> = {}): Promise<string> {
  const agent = await createAgent(path, { adapter, registry, instrumentation: [instrumentation], secrets: (name) => secrets[name] });
  const session = await agent.startSession({ params: { repo: 'acme/api' } });
  await session.turn('Review PR 7');
  await session.close();
  await instrumentation.flush();
  return session.id;
}

function mlflowBackend() {
  let experiments = 0;
  return fakeFetch((r: Request) => {
    if (r.url.includes('experiments/get-by-name')) return experiments ? [200, { experiment: { experiment_id: '7' } }] : [404, { error_code: 'RESOURCE_DOES_NOT_EXIST' }];
    if (r.url.endsWith('experiments/create')) return [200, { experiment_id: String((experiments = 7)) }];
    if (r.url.endsWith('runs/create')) return [200, { run: { info: { run_id: 'run-abc' } } }];
    return [200, {}];
  });
}

describe('the mlops instrumentation', () => {
  it('records a run in MLflow with params, prompt and model versions from the lock, metrics and eval scores', async () => {
    const path = await locked('  exporter: mlflow\n  experiment: pr-evals\n  tags: { team: platform }\n  evaluators: [brevity]\n  capture_content: true');
    const backend = mlflowBackend();
    const t = mlops({ fetch: backend.fetch, evaluators: { brevity: (run: RunRecord) => ({ name: 'brevity', value: (run.output ?? '').length < 50 ? 1 : 0, comment: 'short enough' }) } });
    const id = await runOnce(path, t, harness(SCRIPT), { MLFLOW_TRACKING_URI: 'http://mlflow.test/', MLFLOW_TRACKING_TOKEN: 'tok' });

    assert.ok(backend.requests.every((r) => r.headers.authorization === 'Bearer tok'));
    assert.deepEqual(backend.requests.find((r) => r.url.endsWith('experiments/create'))!.body, { name: 'pr-evals' });
    const created = backend.requests.find((r) => r.url.endsWith('runs/create'))!.body;
    assert.equal(created.experiment_id, '7');
    const tags = Object.fromEntries(created.tags.map((t: { key: string; value: string }) => [t.key, t.value]));
    assert.equal(tags.team, 'platform');
    assert.equal(tags['crewcompose.session.id'], id);
    assert.equal(tags['crewcompose.input'], 'Review PR 7');
    assert.equal(tags['crewcompose.output'], 'Looks good to me.');

    const batches = backend.requests.filter((r) => r.url.endsWith('runs/log-batch')).map((r) => r.body);
    const params = Object.fromEntries(batches.flatMap((b) => b.params ?? []).map((p: { key: string; value: string }) => [p.key, p.value]));
    const lock = JSON.parse(readFileSync(path.replace('.yaml', '.lock'), 'utf8'));
    assert.equal(params['param.repo'], 'acme/api');
    assert.equal(params['agent.version'], '2.1.0');
    assert.equal(params['prompt.sha256'], sha256(PROMPT));
    assert.equal(params['prompt.ref'], 'file:./prompt.md');
    assert.equal(params['prompt.integrity'], lock.references['file:./prompt.md'].integrity);
    assert.equal(params['lock.sha256'], sha256(readFileSync(path.replace('.yaml', '.lock'), 'utf8')));
    assert.equal(params['model.prefer'], 'claude-opus');
    assert.equal(params['model.reasoning'], 'high');
    assert.equal(params['model.used'], 'claude-test-1');
    const metrics = Object.fromEntries(batches.flatMap((b) => b.metrics ?? []).map((m: { key: string; value: number }) => [m.key, m.value]));
    assert.equal(metrics.turns, 1);
    assert.equal(metrics.input_tokens, 12);
    assert.equal(metrics.output_tokens, 5);
    assert.equal(metrics.cost_usd, 0.01);
    assert.equal(metrics['score.brevity'], 1);
    assert.deepEqual(backend.requests.at(-1)!.body.status, 'FINISHED');
    assert.deepEqual(await t.exported(id), { id: 'run-abc', url: 'http://mlflow.test/#/experiments/7/runs/run-abc' });

    await t.score(id, { name: 'human', value: 0.5 });
    const late = backend.requests.at(-1)!;
    assert.ok(late.url.endsWith('runs/log-batch'));
    assert.deepEqual(late.body.metrics.map((m: { key: string; value: number }) => [m.key, m.value]), [['score.human', 0.5]]);
    assert.deepEqual(t.run(id)!.scores.map((s) => s.name), ['brevity', 'human']);
  });

  it('records a run in Langfuse as a trace with a generation and scores', async () => {
    const path = await locked('  exporter: langfuse\n  evaluators: [one]');
    const backend = fakeFetch(() => [207, { successes: [], errors: [] }]);
    // The evaluator sees the output even though the block does not export it.
    const t = mlops({ fetch: backend.fetch, evaluators: { one: (run) => (run.output === 'Looks good to me.' ? 1 : 0) } });
    const id = await runOnce(path, t, harness(SCRIPT), { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_HOST: 'http://langfuse.test' });
    const [request] = backend.requests;
    assert.equal(request!.url, 'http://langfuse.test/api/public/ingestion');
    assert.equal(request!.headers.authorization, `Basic ${Buffer.from('pk:sk').toString('base64')}`);
    const types = request!.body.batch.map((e: { type: string }) => e.type);
    assert.deepEqual(types, ['trace-create', 'generation-create', 'score-create']);
    const [trace, generation, score] = request!.body.batch.map((e: { body: any }) => e.body);
    assert.equal(trace.id, id);
    assert.deepEqual(trace.tags, ['reviewer']);
    assert.equal(trace.version, '2.1.0');
    assert.equal(trace.release, sha256(PROMPT));
    assert.equal(trace.metadata.params['prompt.ref'], 'file:./prompt.md');
    assert.equal(trace.input, undefined, 'no content unless asked');
    assert.equal(trace.output, undefined);
    assert.deepEqual(generation.usageDetails, { input: 12, output: 5 });
    assert.equal(generation.model, 'claude-test-1');
    assert.deepEqual([score.traceId, score.name, score.value, score.dataType], [id, 'one', 1, 'NUMERIC']);
  });

  it('records a run in Weights & Biases with config and summary metrics', async () => {
    const path = await locked('  exporter: wandb\n  experiment: agent-evals');
    const backend = fakeFetch(() => [200, { data: { upsertBucket: { bucket: { id: 'b1', name: 'x', project: { name: 'agent-evals', entity: { name: 'acme' } } } } } }]);
    const t = mlops({ fetch: backend.fetch });
    const id = await runOnce(path, t, harness(SCRIPT), { WANDB_API_KEY: 'key' });
    const [request] = backend.requests;
    assert.equal(request!.url, 'https://api.wandb.ai/graphql');
    assert.equal(request!.headers.authorization, `Basic ${Buffer.from('api:key').toString('base64')}`);
    const vars = request!.body.variables;
    assert.equal(vars.project, 'agent-evals');
    assert.equal(vars.state, 'finished');
    assert.equal(JSON.parse(vars.config)['prompt.sha256'].value, sha256(PROMPT));
    assert.equal(JSON.parse(vars.summaryMetrics).output_tokens, 5);
    const exported = await t.exported(id);
    assert.equal(exported!.url, `https://wandb.ai/acme/agent-evals/runs/${exported!.id}`);
    await t.score(id, { name: 'judge', value: 0.8 });
    assert.equal(JSON.parse(backend.requests.at(-1)!.body.variables.summaryMetrics)['score.judge'], 0.8);
  });

  it('sanitizes W&B run ids without letting distinct session ids collide', async () => {
    const backend = fakeFetch(() => [200, { data: { upsertBucket: { bucket: { id: 'b1', name: 'x', project: { name: 'p', entity: { name: 'acme' } } } } } }]);
    const exporter = wandbExporter({ secrets: (name) => (name === 'WANDB_API_KEY' ? 'key' : undefined), fetch: backend.fetch });
    const base: Omit<RunRecord, 'id'> = {
      name: 'r',
      agent: 'reviewer',
      experiment: 'p',
      startedAt: 0,
      endedAt: 0,
      status: 'finished',
      params: {},
      tags: {},
      versions: { prompt: { sha256: 'x' }, model: { used: [] } },
      metrics: { turns: 0, tool_calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0, guard_denials: 0, duration_s: 0 },
      scores: [],
    };
    // A crew member session id ("<run>:<member>") and an unrelated id that already looks sanitized collide
    // under naive `-` substitution; the exporter must not upsert them into the same W&B bucket.
    const fromCrewMember = await exporter.export({ ...base, id: 'abc:def' });
    const literal = await exporter.export({ ...base, id: 'abc-def' });
    assert.notEqual(fromCrewMember.id, literal.id);
    assert.equal(literal.id, 'abc-def', 'an id that needs no sanitizing is unchanged');
    assert.match(fromCrewMember.id, /^abc-def-[0-9a-f]{8}$/, 'a sanitized id keeps a hash suffix of the original so it stays unique');
  });

  it('refuses to bind an unknown exporter, an unregistered evaluator or a missing credential', async () => {
    const t = mlops();
    await assert.rejects(runOnce(await locked('  exporter: neptune'), t), /exporter "neptune", which is not registered/);
    await assert.rejects(runOnce(await locked('  exporter: mlflow\n  evaluators: [nope]'), t, harness(SCRIPT), { MLFLOW_TRACKING_URI: 'http://x' }), /evaluator "nope"/);
    await assert.rejects(runOnce(await locked('  exporter: mlflow'), t), /needs MLFLOW_TRACKING_URI/);
  });

  it('never fails a run because tracking failed', async () => {
    const errors: string[] = [];
    const backend = fakeFetch(() => [500, { message: 'down' }]);
    const t = mlops({ fetch: backend.fetch, onError: (error) => errors.push(String((error as Error).message)) });
    const id = await runOnce(await locked('  exporter: langfuse'), t, harness(SCRIPT), { LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' });
    assert.equal(await t.exported(id), undefined);
    assert.match(errors[0]!, /langfuse: HTTP 500/);
  });

  it('takes host-registered exporters by name', async () => {
    const seen: RunRecord[] = [];
    const t = mlops({ exporters: { memory: () => ({ name: 'memory', export: async (run) => (seen.push(run), { id: run.id }), score: async () => {} }) } });
    const id = await runOnce(await locked('  exporter: memory\n  params: false'), t);
    assert.equal(seen[0]!.id, id);
    assert.deepEqual(seen[0]!.params, {});
    assert.equal(seen[0]!.status, 'finished');
  });

  it('is loaded by default for files with an mlops block', async () => {
    const found = await defaultInstrumentation([{ mlops: { exporter: 'mlflow' } }], {});
    assert.equal(found.length, 1);
    assert.ok(found[0] instanceof MlopsInstrumentation);
    assert.deepEqual(await defaultInstrumentation([{}], {}), []);
  });
});
