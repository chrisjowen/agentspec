// Run the triage agent once on a scripted model, with telemetry and run tracking.
//
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 MLFLOW_TRACKING_URI=http://localhost:5000 \
//     node --conditions=crewcompose-source examples/telemetry/run.ts
//
// With no OTLP endpoint the agent runs without telemetry; MLFLOW_TRACKING_URI is required
// because the file asks for MLflow tracking.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@crewcompose/adapter';
import { referenceAdapter, ScriptedModel } from '@crewcompose/adapter/conformance';
import { registerEvaluator } from '@crewcompose/mlops';
import { shutdown } from '@crewcompose/otel';
import { DirectoryRegistry } from 'crewcompose';

const here = fileURLToPath(new URL('.', import.meta.url));
const model = new ScriptedModel();
model.push([{ tool_calls: [{ name: 'search_issues', args: { q: 'login fails' } }] }, { text: 'bug: login fails on Safari, no duplicate found.' }]);

registerEvaluator('labelled', (run) => (/^(bug|feature|question|duplicate):/.test(run.output ?? '') ? 1 : 0));

const agent = await createAgent(join(here, 'config.yaml'), {
  adapter: referenceAdapter(model),
  registry: new DirectoryRegistry(join(here, '../../registry'), { defaultRegistry: 'crewcompose' }),
  tools: { search_issues: () => [] },
});
console.log(await agent.run('Login fails on Safari'));
await shutdown();
