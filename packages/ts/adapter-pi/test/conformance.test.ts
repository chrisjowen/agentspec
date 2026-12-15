import { runConformance } from '@agentspec/adapter/conformance';
import { scriptedPiAdapter } from '../src/testing.ts';

runConformance({ name: 'pi', adapter: (script) => scriptedPiAdapter(script) });
