import { esc } from './utils.ts';

/* ===================================================================== YAML highlighting */

function hlValue(v: string): string {
  if (!v) return '';
  const m = v.match(/^(\s*)(.*?)(\s+#.*)?$/)!;
  const [, lead = '', body = '', com] = m;
  let out = esc(lead);
  if (/^(file:|agent:\/\/|prompts:\/\/|ext:\/\/|mcp:\/\/)/.test(body)) out += `<span class="t-ref">${esc(body)}</span>`;
  else if (/^-?\d+(\.\d+)?$|^(true|false|null)$/.test(body)) out += `<span class="t-num">${esc(body)}</span>`;
  else if (/^[[{|>]/.test(body)) out += body.split(/([[\]{},:|>])/).map((p) => (/^[[\]{},:|>]$/.test(p) ? `<span class="t-p">${p}</span>` : `<span class="t-str">${esc(p)}</span>`)).join('');
  else out += `<span class="t-str">${esc(body)}</span>`;
  if (com) out += `<span class="t-c">${esc(com)}</span>`;
  return out.replace(/(sk-or-v1-[\w]+|sk-[\w-]{8,}|\$\{secret:[^}]*\})/g, '<span class="t-sec">$1</span>');
}

const POLICY_WORDS = /\b(package|import|default|if|else|contains|some|every|in|not|with|as|permit|forbid|when|unless|principal|action|resource|context)\b/g;

export function hlLine(line: string, md: boolean, policy = false): string {
  if (policy) {
    const at = line.search(/#|\/\//);
    const code = at < 0 ? line : line.slice(0, at);
    const body = esc(code).replace(POLICY_WORDS, '<span class="t-key">$1</span>');
    return at < 0 ? body : `${body}<span class="t-c">${esc(line.slice(at))}</span>`;
  }
  if (md) return line.startsWith('---') || /^\w+:/.test(line) ? `<span class="t-p">${esc(line)}</span>` : esc(line);
  if (/^\s*#/.test(line)) return `<span class="t-c">${esc(line)}</span>`;
  const m = line.match(/^(\s*)(- )?([\w.@/-]+)(:)(.*)$/);
  if (m) return `${esc(m[1])}${m[2] ? '<span class="t-p">- </span>' : ''}<span class="t-key">${esc(m[3])}</span><span class="t-p">:</span>${hlValue(m[5]!)}`;
  const d = line.match(/^(\s*)(- )(.*)$/);
  if (d) return `${esc(d[1])}<span class="t-p">- </span>${hlValue(d[3]!)}`;
  return esc(line);
}

/* ===================================================================== markdown (replies) */

function inline(text: string): string {
  return esc(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer nofollow">$1</a>')
    .replace(/\[(\d+)\]/g, '<sup>[$1]</sup>');
}

/** A small, escaping Markdown renderer for model replies: paragraphs, headings, lists, code, bold, links. */
export function markdown(text: string): string {
  const out: string[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  let para: string[] = [];
  let list: { tag: 'ul' | 'ol'; items: string[] } | undefined;
  const flush = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      flush();
      const code: string[] = [];
      while (++i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i]!);
      out.push(`<pre>${esc(code.join('\n'))}</pre>`);
      continue;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (para.length || (list && list.tag !== tag)) flush();
      list ??= { tag, items: [] };
      list.items.push((bullet ?? numbered)![1]!);
    } else if (heading) {
      flush();
      out.push(`<h4>${inline(heading[1]!)}</h4>`);
    } else if (line.trim() === '' || /^-{3,}$/.test(line.trim())) {
      flush();
    } else {
      if (list) flush();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}
