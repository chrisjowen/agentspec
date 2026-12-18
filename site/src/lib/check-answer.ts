/**
 * What the playground runner's answer to POST /api/playground/check means for the page.
 *
 * - `check`: a 200 with the runner's JSON carries the check result (valid or not) for the files.
 * - `request`: the runner refused the request itself (a 4xx with its JSON `error`, such as a
 *   file over the size limit); the page shows it as a problem with the files.
 * - `unreachable`: anything else (a 5xx, or a page that is not the runner's JSON, such as the
 *   ingress's 502 while the runner restarts). Nothing is wrong with the files, so the page
 *   says the runner is offline rather than reporting a validation error.
 */
export type CheckAnswer<C> = { kind: 'check'; check: C } | { kind: 'request'; message: string } | { kind: 'unreachable' };

export function checkAnswer<C>(status: number, body: Record<string, unknown>): CheckAnswer<C> {
  if (status === 200 && typeof body.ok === 'boolean') return { kind: 'check', check: body as C };
  if (status >= 400 && status < 500 && typeof body.error === 'string') return { kind: 'request', message: body.error };
  return { kind: 'unreachable' };
}
