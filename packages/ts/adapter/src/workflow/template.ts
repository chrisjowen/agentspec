/**
 * crew/v2 templating (§9): `{{dotted.path}}` interpolation and the structured `when:` /
 * `until:` conditions. The evaluator lives in `crewcompose`, shared with agent/v1's
 * `{{params...}}` templates and `when:`.
 */
export { lookup, render, renderString, renderText, stringify, TemplateError, test, type Condition, type Scope } from 'crewcompose';
