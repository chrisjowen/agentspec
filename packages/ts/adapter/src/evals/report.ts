import type { EvalReport, ExpectationResult } from './types.ts';

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[ch]!);
}

/** The messages of every failed expectation, nested ones included. */
export function failures(expectations: ExpectationResult[]): string[] {
  return expectations.flatMap((e) => (e.passed ? [] : [`expect[${e.index}] ${e.kind}: ${e.message ?? 'failed'}`]));
}

/**
 * A JUnit XML report (EVALS_SPEC.md §7): one `testsuite` per eval document and one `testcase`
 * per case, failed with the messages of its failing attempts.
 */
export function junitXml(report: EvalReport): string {
  const suites = new Map<string, EvalReport['cases']>();
  for (const c of report.cases) suites.set(c.suite, [...(suites.get(c.suite) ?? []), c]);
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
  lines.push(`<testsuites name="${escapeXml(report.subject.name)}" tests="${report.summary.cases}" failures="${report.summary.failed}" time="${(report.duration_ms / 1000).toFixed(3)}">`);
  for (const [suite, cases] of suites) {
    const time = cases.reduce((sum, c) => sum + c.attempts.reduce((s, a) => s + a.duration_ms, 0), 0) / 1000;
    lines.push(`  <testsuite name="${escapeXml(suite)}" tests="${cases.length}" failures="${cases.filter((c) => !c.passed).length}" time="${time.toFixed(3)}">`);
    for (const c of cases) {
      const caseTime = c.attempts.reduce((s, a) => s + a.duration_ms, 0) / 1000;
      lines.push(`    <testcase classname="${escapeXml(report.subject.name)}" name="${escapeXml(c.id)}" time="${caseTime.toFixed(3)}">`);
      if (!c.passed) {
        const detail = c.attempts
          .filter((a) => !a.passed)
          .map((a) => [`attempt ${a.attempt}:`, ...(a.error ? [`  error: ${a.error}`] : []), ...failures(a.expectations).map((f) => `  ${f}`), ...(a.limits?.exceeded ?? []).map((l) => `  over ${l}`)].join('\n'))
          .join('\n');
        const message = `${c.attempts.filter((a) => a.passed).length}/${c.attempts.length} attempts passed; ${c.pass_rate} needed`;
        lines.push(`      <failure message="${escapeXml(message)}">${escapeXml(detail)}</failure>`);
      }
      lines.push('    </testcase>');
    }
    lines.push('  </testsuite>');
  }
  lines.push('</testsuites>');
  return `${lines.join('\n')}\n`;
}
