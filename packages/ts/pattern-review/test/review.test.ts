import { referenceAdapter, runCrewConformance } from '@agentspec/adapter/conformance';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['review@1'] });
