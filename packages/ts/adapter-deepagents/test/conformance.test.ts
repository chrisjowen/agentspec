import { runConformance, runCrewConformance } from '@crewcompose/adapter/conformance';
import { DeepAgentsAdapter } from '../src/index.ts';
import { ScriptedChatModel } from '../src/testing.ts';

const adapter = (script: ConstructorParameters<typeof ScriptedChatModel>[0]) => new DeepAgentsAdapter({ model: new ScriptedChatModel(script), onNotice: () => {} });
runConformance({ name: 'deepagents (ts)', adapter });
runCrewConformance({ name: 'deepagents (ts)', adapter });
