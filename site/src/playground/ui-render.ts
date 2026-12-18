import type { Json } from './types.ts';
import { $, P } from './state.ts';
import { esc, short } from './utils.ts';
import { scrollLog, thinking } from './chat.ts';
import { badge } from './trace.ts';

/*
 * Renders ui@1 trees from the openui library (registry/ui-lib/crewcompose/openui) as DOM. The
 * payload is data: text goes in through textContent, images only from https URLs, and nothing
 * from it is ever parsed as HTML. A component the playground has no renderer for (a host's own,
 * such as acme.trip-carousel) is shown as itself, its name and props as they arrived.
 */

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function el(tag: string, cls?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Fill the message box, as the openui library says a host sends a button press or a form back: as the user's next message. */
function reply(text: string): void {
  const input = $('input') as HTMLTextAreaElement;
  input.value = text;
  input.dispatchEvent(new Event('input'));
  input.focus();
}

function children(node: Json): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (const child of Array.isArray(node.children) ? node.children : []) out.push(render(child));
  if (isObject(node.slots)) {
    for (const [name, value] of Object.entries(node.slots)) {
      const slot = el('div', 'ui-slot');
      slot.dataset.slot = name;
      for (const child of Array.isArray(value) ? value : [value]) slot.append(render(child));
      out.push(slot);
    }
  }
  return out;
}

const RENDERERS: Record<string, (props: Json, node: Json) => HTMLElement> = {
  stack: (_props, node) => {
    const box = el('div', 'ui-stack');
    box.append(...children(node));
    return box;
  },
  card: (props, node) => {
    const box = el('div', 'ui-card');
    if (props.title !== undefined) box.append(el('div', 'ui-card-title', String(props.title)));
    if (props.subtitle !== undefined) box.append(el('div', 'ui-card-sub', String(props.subtitle)));
    box.append(...children(node));
    return box;
  },
  text: (props) => el('p', 'ui-text', String(props.text ?? '')),
  list: (props) => {
    const list = el('ul', 'ui-list');
    for (const item of Array.isArray(props.items) ? props.items : []) list.append(el('li', undefined, typeof item === 'string' ? item : JSON.stringify(item)));
    return list;
  },
  table: (props) => {
    const table = el('table', 'ui-table');
    const head = el('tr');
    for (const c of Array.isArray(props.columns) ? props.columns : []) head.append(el('th', undefined, String(c)));
    table.append(head);
    for (const row of Array.isArray(props.rows) ? props.rows : []) {
      const tr = el('tr');
      for (const cell of Array.isArray(row) ? row : [row]) tr.append(el('td', undefined, typeof cell === 'string' ? cell : JSON.stringify(cell)));
      table.append(tr);
    }
    return table;
  },
  button: (props) => {
    const button = el('button', 'btn ui-button', String(props.label ?? props.action ?? 'OK')) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', () => reply(String(props.action ?? props.label ?? '')));
    return button;
  },
  form: (props) => {
    const form = el('form', 'ui-form') as HTMLFormElement;
    if (props.title !== undefined) form.append(el('div', 'ui-card-title', String(props.title)));
    const fields = (Array.isArray(props.fields) ? props.fields : []).filter(isObject);
    for (const field of fields) {
      const label = el('label', 'ui-field');
      label.append(el('span', undefined, String(field.label ?? field.name ?? '')));
      const input = el('input') as HTMLInputElement;
      input.name = String(field.name ?? '');
      input.type = ['text', 'date', 'number', 'email'].includes(String(field.type)) ? String(field.type) : 'text';
      label.append(input);
      form.append(label);
    }
    const submit = el('button', 'btn ui-button', String(props.submit ?? 'Send')) as HTMLButtonElement;
    submit.type = 'submit';
    form.append(submit);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const values = fields.map((f) => `${String(f.label ?? f.name)}: ${(form.elements.namedItem(String(f.name ?? '')) as HTMLInputElement | null)?.value ?? ''}`);
      reply(`${String(props.title ?? 'Form')}: ${values.join(', ')}`);
    });
    return form;
  },
  image: (props) => {
    const src = String(props.src ?? '');
    if (!/^https:\/\//.test(src)) return el('div', 'ui-custom', `[image: ${String(props.alt ?? 'not shown: only https images')}]`);
    const img = el('img', 'ui-image') as HTMLImageElement;
    img.src = src;
    img.alt = String(props.alt ?? '');
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    return img;
  },
};

/** One node, and its children, as DOM. */
export function render(node: unknown): HTMLElement {
  if (!isObject(node) || typeof node.component !== 'string') return el('div', 'ui-custom', short(node, 200));
  const props = isObject(node.props) ? node.props : {};
  const renderer = Object.hasOwn(RENDERERS, node.component) ? RENDERERS[node.component] : undefined;
  if (renderer) return renderer(props, node);
  // A custom component: shown as it arrived, untouched, with its children rendered inside.
  const box = el('div', 'ui-custom');
  box.append(el('div', 'ui-custom-name', node.component), el('pre', 'ui-custom-props', JSON.stringify(props, null, 2)));
  box.append(...children(node));
  return box;
}

/** A `ui` stream event as a chat message: the rendered tree, its library and its text fallback. */
export function addUi(e: Json): void {
  thinking(undefined);
  const msg = el('div', 'msg bot ui-msg');
  const avatar = el('span', 'avatar', e.member ? String(e.member).slice(0, 2).toUpperCase() : P().avatar);
  avatar.style.background = P().color;
  const bubble = el('div', 'bubble');
  const content = el('div', 'content ui-root');
  content.append(render(e.payload));
  bubble.append(content);
  const byline = el('div', 'byline');
  byline.innerHTML = `<span>${e.member ? `${esc(e.member)} · ` : ''}ui · ${esc(e.library)}</span>${e.fallback ? `<details class="ui-fallback"><summary>text fallback</summary><pre>${esc(e.fallback)}</pre></details>` : ''}`;
  bubble.append(byline);
  msg.append(avatar, bubble);
  $('log').appendChild(msg);
  scrollLog();
  badge('dotChat');
}
