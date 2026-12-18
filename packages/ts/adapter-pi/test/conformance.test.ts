import { runConformance, runCrewConformance } from '@crewcompose/adapter/conformance';
import { scriptedPiAdapter } from '../src/testing.ts';

const textOnly = 'Pi assistant messages carry text only, so a model cannot answer with a file';
runConformance({
  name: 'pi',
  adapter: (script) => scriptedPiAdapter(script),
  skip: {
    '55-io-output-refused': textOnly,
    // Pi's faux provider computes each message's usage itself, so a scripted cost never reaches the session stats.
    '75-limit-budget': 'the faux provider reports no cost',
  },
});
runCrewConformance({ name: 'pi', adapter: (script) => scriptedPiAdapter(script) });
