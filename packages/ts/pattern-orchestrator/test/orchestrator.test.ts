import { referenceAdapter, runCrewConformance } from '@crewcompose/adapter/conformance';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['orchestrator@1'] });
