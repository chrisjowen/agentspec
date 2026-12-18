import { referenceAdapter, runCrewConformance } from '@agentspec/adapter/conformance';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['hierarchy@1'] });
