import { referenceAdapter, runCrewConformance } from '@agentspec/adapter/conformance';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['orchestrator@1'] });
