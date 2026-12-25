// Elements made from data, and a patch that changes only what differs. A node that stays keeps
// its focus, its scroll position, its open state and what is typed into it. Text goes in as text
// nodes only: nothing here parses markup.

export type Child = Node | string | number | null | undefined | false | Child[];

type Handlers = Record<string, (event: Event) => void>;
export interface Props {
  on?: Handlers;
  [name: string]: string | number | boolean | Handlers | undefined | null;
}

/** The handlers of an element, taken over by the element that stays when it is patched. */
const handlers = new WeakMap<Element, Handlers>();
const listening = new WeakMap<Element, Set<string>>();
/** What a form control should hold. */
const values = new WeakMap<Element, string>();

const SVG = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'rect', 'path', 'line', 'circle', 'g', 'title']);

function listen(element: Element, on: Handlers): void {
  handlers.set(element, on);
  let types = listening.get(element);
  if (!types) listening.set(element, (types = new Set()));
  for (const type of Object.keys(on)) {
    if (types.has(type)) continue;
    types.add(type);
    element.addEventListener(type, (event) => handlers.get(element)?.[type]?.(event));
  }
}

function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(parent, child);
    else parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

/** `key` names an element among its siblings; `value` sets a form control. */
export function h(tag: string, props: Props | null, ...children: Child[]): HTMLElement {
  const element = (
    SVG_TAGS.has(tag) ? document.createElementNS(SVG, tag) : document.createElement(tag)
  ) as HTMLElement;
  let value: string | undefined;
  const { on, ...attributes } = props ?? {};
  if (on) listen(element, on);
  for (const [name, raw] of Object.entries(attributes as Record<string, string | number | boolean | undefined | null>)) {
    if (raw === undefined || raw === null || raw === false) continue;
    if (name === 'value') value = String(raw);
    else element.setAttribute(name === 'key' ? 'data-key' : name, raw === true ? '' : String(raw));
  }
  append(element, children);
  if (value !== undefined) {
    values.set(element, value);
    (element as HTMLInputElement).value = value;
  }
  return element;
}

const keyOf = (node: Node): string | null => (node instanceof Element ? node.getAttribute('data-key') : null);

function patchElement(old: Element, next: Element): void {
  for (const { name } of [...old.attributes]) {
    // What the user opened stays open.
    if (!next.hasAttribute(name) && !(name === 'open' && old.tagName === 'DETAILS')) old.removeAttribute(name);
  }
  for (const { name, value } of [...next.attributes]) {
    if (old.getAttribute(name) !== value) old.setAttribute(name, value);
  }
  const on = handlers.get(next);
  if (on) listen(old, on);
  else handlers.delete(old);
  patch(old, [...next.childNodes]);
  const value = values.get(next);
  if (value !== undefined) {
    values.set(old, value);
    // Only when it differs: setting it would move the caret and break an input method.
    if ((old as HTMLInputElement).value !== value) (old as HTMLInputElement).value = value;
  }
}

/** Makes the children of `parent` look like `next`, keeping the nodes that are still there. */
export function patch(parent: Node, next: readonly Node[]): void {
  const keys = new Set(next.map(keyOf).filter((key) => key !== null));
  // Keyed nodes that are gone leave first, so that those that stay need not move.
  for (const node of [...parent.childNodes]) {
    const key = keyOf(node);
    if (key !== null && !keys.has(key)) parent.removeChild(node);
  }
  const keyed = new Map<string, Node>();
  for (const node of parent.childNodes) {
    const key = keyOf(node);
    if (key !== null) keyed.set(key, node);
  }
  let at = parent.firstChild;
  for (const wanted of next) {
    const key = keyOf(wanted);
    let old: Node | null | undefined;
    if (key !== null) {
      old = keyed.get(key);
      keyed.delete(key);
    } else if (at && keyOf(at) === null && at.nodeName === wanted.nodeName) {
      old = at;
    }
    if (!old || old.nodeName !== wanted.nodeName) {
      if (old === at) at = at?.nextSibling ?? null;
      if (old) parent.removeChild(old);
      parent.insertBefore(wanted, at);
      continue;
    }
    if (old === at) at = at.nextSibling;
    else parent.insertBefore(old, at);
    if (old instanceof Element) patchElement(old, wanted as Element);
    else if (old.nodeValue !== wanted.nodeValue) old.nodeValue = wanted.nodeValue;
  }
  while (at) {
    const following: ChildNode | null = at.nextSibling;
    parent.removeChild(at);
    at = following;
  }
}
