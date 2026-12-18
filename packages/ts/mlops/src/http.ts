import { BindingError } from '@crewcompose/adapter';
import type { ExporterContext } from './types.ts';

/** A tracking backend refused a request. */
export class MlopsExportError extends Error {
  readonly status: number;

  constructor(exporter: string, status: number, detail: string) {
    super(`${exporter}: HTTP ${status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
    this.name = 'MlopsExportError';
    this.status = status;
  }
}

/** Send JSON and read JSON back; anything but a 2xx is a MlopsExportError. */
export async function sendJson(context: ExporterContext, exporter: string, url: string, body: unknown, headers: Record<string, string>): Promise<any> {
  const response = await context.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const text = await response.text();
  if (!response.ok) throw new MlopsExportError(exporter, response.status, text);
  return text ? JSON.parse(text) : {};
}

/** A secret the exporter needs; missing fails the bind. */
export function required(context: ExporterContext, exporter: string, name: string): string {
  const value = context.secrets(name);
  if (value === undefined || value === '') throw new BindingError(`the ${exporter} exporter needs ${name}, which is not set`);
  return value;
}

/** `Basic` credentials. */
export function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

/** A flat map of string values: nested values as JSON, each cut to `max` characters. */
export function flatten(values: Record<string, unknown>, prefix = '', max = 6000): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    result[`${prefix}${key}`] = (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, max);
  }
  return result;
}
