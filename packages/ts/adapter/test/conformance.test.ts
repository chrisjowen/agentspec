import { runConformance, runCrewConformance } from '../src/conformance/index.ts';
import { referenceAdapter } from './reference-adapter.ts';

runConformance({ name: 'reference', adapter: referenceAdapter });
runCrewConformance({ name: 'reference', adapter: referenceAdapter });
