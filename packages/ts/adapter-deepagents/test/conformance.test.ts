import { runConformance } from '@agentspec/adapter/conformance';
import { DeepAgentsAdapter } from '../src/index.ts';
import { ScriptedChatModel } from '../src/testing.ts';

runConformance({
  name: 'deepagents (ts)',
  adapter: (script) => new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} }),
});
