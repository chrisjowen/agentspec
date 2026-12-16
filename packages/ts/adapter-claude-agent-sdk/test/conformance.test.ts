import { runConformance, runCrewConformance } from '@agentspec/adapter/conformance';
import { scriptedClaudeAdapter } from '../src/testing.ts';

const adapter = (script: Parameters<typeof scriptedClaudeAdapter>[0]) => scriptedClaudeAdapter(script, { onNotice: () => {} });
runConformance({ name: 'claude-agent-sdk (ts)', adapter });
runCrewConformance({ name: 'claude-agent-sdk (ts)', adapter });
