import { runConformance, runCrewConformance } from '@agentspec/adapter/conformance';
import { scriptedPiAdapter } from '../src/testing.ts';

runConformance({
  name: 'pi',
  adapter: (script) => scriptedPiAdapter(script),
  // Pi's faux provider computes each message's usage itself, so a scripted cost never reaches the session stats.
  skip: { '41-limit-budget': "the faux provider reports no cost" },
});
runCrewConformance({ name: 'pi', adapter: (script) => scriptedPiAdapter(script) });
