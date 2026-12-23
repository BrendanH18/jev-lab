// Building the page: elements, selectors, and redraws that keep keyboard focus.

export const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), ' +
  'textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

// `style` takes an object of values computed at run time. The Content Security Policy blocks style as text.
export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "value" && "value" in node) node.value = v;
    else if (k === "checked") node.checked = !!v;
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
// A redraw keeps keyboard focus. When focus is inside `el`, the control in the new content with the same identity
// (data-key, id, data-id or name, held by no other control) takes it back, with its caret when the text is unchanged.
// Labels and positions are never used: "Remove level 0" or a row's "Label is right" name another entry once one is
// removed, and another Enter would act on it. Give a control that should keep focus a data-key that follows its
// entry. Otherwise `el` itself holds focus instead of <body>, and the next redraw of `el` tries the control again (a
// button disabled while a call runs gets focus back when it returns). Redraws with focus outside `el` cost nothing,
// and a caller's own .focus() after mount still wins.
export function mount(target, ...nodes) {
  return redraw(target, (el) => place(el, nodes));
}
// mount() for a container that `change` updates itself.
export function redraw(target, change) {
  const el = typeof target === "string" ? $(target) : target;
  const doc = el.ownerDocument;
  const active = doc?.activeElement;
  let key = null;
  let onlyIfFound = false;
  // A fallback container stands in for the control it lost, through redraws around it and inside it.
  const held = active && fallback?.el === active ? fallback.key : null;
  if (!restoring && active && typeof el.contains === "function") {
    if (active === el) key = held;
    else if (el.contains(active)) key = held || focusKey(active, el);
    else if (held && active.contains(el)) [key, onlyIfFound] = [held, true];
  }
  change(el);
  if (!key) return el;
  // A control that stayed kept its focus. Focusing it would lay out the page.
  const stayed = active !== el && doc.activeElement === active && el.contains(active);
  if (held || !stayed) restoreFocus(el, doc, active, key, onlyIfFound || stayed);
  return el;
}
// Makes `nodes` the children of `el`. One that is a child already stays in the page, with its layout, scroll position
// and focus: the others are put around it.
export function place(el, nodes) {
  const next = nodes.flat(Infinity).filter(Boolean);
  if (!next.some((node) => node.parentNode === el)) return el.replaceChildren(...next);
  const stay = new Set(next);
  const gone = [...el.childNodes].filter((child) => !stay.has(child));
  // Removing the focus lays out the page, so it comes first: a layout halfway through the update would scroll the page.
  gone.find((child) => child.contains(el.ownerDocument.activeElement))?.remove();
  for (const child of gone) child.remove();
  let at = el.firstChild;
  for (const node of next) {
    if (node === at) at = at.nextSibling;
    else if (at) at.before(node);
    else el.append(node);
  }
}
// Whether focus fell out of the page content: on <body>, or on a container that mount() focused because the control
// that had focus is gone. Callers that pick a better control after a redraw check this rather than <body> alone.
export function focusLost() {
  const active = document.activeElement;
  return !active || active === document.body || active === fallback?.el;
}
let restoring = false;
let fallback = null; // { el, key }: the container holding focus for a control its last redraw removed
function focusSig(node) {
  const tag = node.tagName.toLowerCase();
  const attr = (name) => node.getAttribute(name) || "";
  // data-key first: an explicit focus key beats an id built from a position (pol-on-0).
  if (attr("data-key")) return `${tag}[data-key=${attr("data-key")}]`;
  if (node.id) return `#${node.id}`;
  if (attr("data-id")) return `${tag}[data-id=${attr("data-id")}]`;
  if (!attr("name")) return null;
  return `${tag}[name=${attr("name")}]${/^(radio|checkbox)$/.test(attr("type")) ? `=${node.value}` : ""}`;
}
function focusKey(node, root) {
  const tag = node.tagName?.toLowerCase();
  if (!tag || typeof root.querySelectorAll !== "function") return null;
  const sig = focusSig(node);
  // An identity two controls share (data-id on each of a row's buttons) names neither.
  const unique = sig !== null && [...root.querySelectorAll(tag)].filter((n) => focusSig(n) === sig).length === 1;
  const key = { tag, sig, unique };
  if (typeof node.selectionStart === "number" && typeof node.value === "string")
    Object.assign(key, { value: node.value, start: node.selectionStart, end: node.selectionEnd });
  return key;
}
function canFocus(node) {
  if (node.disabled === true || node.hidden === true) return false;
  return !node.closest?.("[hidden], [inert]");
}
function restoreFocus(el, doc, active, key, onlyIfFound = false) {
  // Someone else moved focus while the content changed (a layer, a handler): leave it there.
  const now = doc.activeElement;
  if (now && now !== el && now !== doc.body && now !== active && now.isConnected !== false) return;
  const kept = active !== el && active !== fallback?.el && active.isConnected !== false && el.contains(active);
  const matches = kept || !key.unique ? [] : [...el.querySelectorAll(key.tag)].filter((n) => focusSig(n) === key.sig);
  const found = kept ? active : matches.length === 1 ? matches[0] : null;
  restoring = true;
  try {
    if (found && canFocus(found)) {
      found.focus({ preventScroll: true });
      if (doc.activeElement === found) {
        // A moved control (Move down) can land off screen: bring it just into view, and leave it be when it shows.
        found.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        // Nor under the sticky top bar, for controls in the page itself (not the bar, a drawer or a dialog).
        const below = doc.querySelector?.(".topbar")?.getBoundingClientRect?.().bottom;
        const top = found.getBoundingClientRect?.().top;
        const inLayer = found.closest?.('.topbar, [role="dialog"]');
        if (!inLayer && below > 0 && top < below) doc.defaultView?.scrollBy?.(0, top - below - 8);
        if (key.value !== undefined && found.value === key.value && typeof found.setSelectionRange === "function") {
          try {
            found.setSelectionRange(key.start, key.end);
          } catch {} // types such as number have no caret
        }
        return;
      }
    }
    // A redraw inside a fallback container only hands focus back; it never moves the fallback.
    if (onlyIfFound) return;
    if (doc.activeElement === el) {
      fallback = { el, key };
      return;
    }
    const added = !el.hasAttribute("tabindex") && !el.matches?.(FOCUSABLE);
    if (added) el.setAttribute("tabindex", "-1");
    el.setAttribute("data-focus-fallback", "");
    el.focus({ preventScroll: true });
    if (doc.activeElement !== el) {
      el.removeAttribute("data-focus-fallback");
      if (added) el.removeAttribute("tabindex");
      return;
    }
    fallback = { el, key };
    el.addEventListener(
      "blur",
      () => {
        el.removeAttribute("data-focus-fallback");
        if (added) el.removeAttribute("tabindex");
        if (fallback?.el === el) fallback = null;
      },
      { once: true },
    );
  } finally {
    restoring = false;
  }
}
const disclosures = new Map(); // key -> the last <details> drawn for it

// A disclosure that stays as the page shows it across redraws. It reads the last node rather than a toggle event,
// which comes a task after the click: a redraw in between would undo the click.
export function more(key, label, ...children) {
  const details = h(
    "details",
    { class: "more", open: !!disclosures.get(key)?.open },
    h("summary", { "data-key": `more:${key}` }, label),
    children,
  );
  disclosures.set(key, details);
  return details;
}
export function debounce(fn, wait) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}
