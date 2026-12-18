import { runConformance, runCrewConformance } from '@crewcompose/adapter/conformance';
import { scriptedClaudeAdapter } from '../src/testing.ts';

const adapter = (script: Parameters<typeof scriptedClaudeAdapter>[0]) => scriptedClaudeAdapter(script, { onNotice: () => {} });
const textOnly = 'Claude Code answers with text only, so a model cannot answer with a file';
runConformance({
  name: 'claude-agent-sdk (ts)',
  adapter,
  skip: { '55-io-output-refused': textOnly },
});
runCrewConformance({ name: 'claude-agent-sdk (ts)', adapter });
