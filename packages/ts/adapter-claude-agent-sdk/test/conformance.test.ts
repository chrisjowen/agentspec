import { runConformance } from '@agentspec/adapter/conformance';
import { scriptedClaudeAdapter } from '../src/testing.ts';

runConformance({ name: 'claude-agent-sdk (ts)', adapter: (script) => scriptedClaudeAdapter(script, { onNotice: () => {} }) });
