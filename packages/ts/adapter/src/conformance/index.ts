/**
 * Shared adapter conformance suite. The scenarios live in the repository's
 * `conformance/scenarios` directory as YAML, so the TypeScript and Python
 * runners check every adapter against the same expectations.
 *
 * An adapter's test supplies a factory that builds the adapter around a
 * {@link ScriptedModel}: a fake model backend that answers from the scenario's
 * script and records what the model was shown.
 */
export { liveSmoke, runConformance, runScenario, scenarioFiles, type LiveSmokeResult } from './agents.ts';
export { crewScenarioFiles, liveCrewSmoke, runCrewConformance, runCrewScenario, type CrewConformanceTarget, type LiveCrewSmokeResult } from './crews.ts';
export { referenceAdapter, referenceCapabilities, referenceCrew } from './reference.ts';
export { runSessionStoreConformance, turnRecord, type SessionStoreTarget } from './stores.ts';
export { CONFORMANCE_DIR, ScriptedModel, startFakeRemote, stepParts, type ConformanceTarget, type FakeRemote, type ScriptedToolCall, type ScriptStep } from './scripted.ts';
