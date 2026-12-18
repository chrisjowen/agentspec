/* ===================================================================== utilities */

export const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
export const short = (s: unknown, n = 140) => {
  const text = typeof s === 'string' ? s : JSON.stringify(s) ?? '';
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};
export const usd = (n: number, digits = 4) => `$${n.toFixed(digits)}`;

export const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};
