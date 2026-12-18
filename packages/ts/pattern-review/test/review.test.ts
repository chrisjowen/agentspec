import { referenceAdapter, runCrewConformance } from '@crewcompose/adapter/conformance';

runCrewConformance({ name: 'reference', adapter: referenceAdapter, patterns: ['review@1'] });
