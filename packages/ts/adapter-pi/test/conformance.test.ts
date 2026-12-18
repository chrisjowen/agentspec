import { runConformance, runCrewConformance } from '@agentspec/adapter/conformance';
import { scriptedPiAdapter } from '../src/testing.ts';

const textOnly = 'Pi assistant messages carry text only, so a model cannot answer with a file';
runConformance({
  name: 'pi',
  adapter: (script) => scriptedPiAdapter(script),
  skip: { '55-io-output-refused': textOnly },
});
runCrewConformance({ name: 'pi', adapter: (script) => scriptedPiAdapter(script) });
