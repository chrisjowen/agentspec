import data from '../generated/data.json' with { type: 'json' };

export type Support = 'native' | 'emulated' | 'unsupported';

export interface CapabilityRow {
  part: string;
  support: Support;
  how: string;
}

export interface CrewCapabilityRow {
  capability: string;
  supported: boolean;
  meaning: string;
}

export interface AdapterInfo {
  id: string;
  harness: string;
  language: string;
  package: string;
  dir: string;
  className: string;
  rows: CapabilityRow[];
  crew: CrewCapabilityRow[];
}

export const adapters = data.adapters as AdapterInfo[];
export const events = data.events as { event: string; when: string; effect_of_a_guard_s_deny: string }[];
export const diagnostics = data.diagnostics as { code: string; meaning: string }[];
export const referenceKinds = data.referenceKinds as { field: string; accepted_references: string }[];
export const versions = data.versions as { written: string; matches: string }[];
export const model = data.model as { key: string; type: string; meaning: string }[];
export const match = data.match as { key: string; matched_against: string }[];
export const mcpForms = data.mcpForms as { form: string; keys: string }[];
export const topLevel = data.topLevel as { key: string; type: string; required: string; section: string }[];
export const crewEvents = data.crewEvents as { event: string; when: string; effect_of_a_guard_s_deny: string }[];
export const crewCodes = data.crewCodes as { code: string; meaning: string }[];
export const crewCapabilities = data.crewCapabilities as { capability: string; meaning: string }[];
export const remoteProtocols = data.remoteProtocols as { protocol: string; keys: string; what_the_runtime_does: string }[];
export const metadata = data.metadata as { key: string; type: string; meaning: string }[];
export const evalFixtures = data.evalFixtures as { key: string; doubles: string }[];
export const evalExpectations = data.evalExpectations as { expectation: string; holds_when: string }[];
export const evalResults = data.evalResults as { subject: string; result: string }[];

export function adapter(id: string): AdapterInfo {
  const found = adapters.find((a) => a.id === id);
  if (!found) throw new Error(`no adapter ${id} in src/generated/data.json`);
  return found;
}

export function tally(rows: CapabilityRow[]): Record<Support, number> {
  const counts: Record<Support, number> = { native: 0, emulated: 0, unsupported: 0 };
  for (const row of rows) counts[row.support]++;
  return counts;
}
