// Shared helpers for the Jev Lab pages: API calls (with the session token), formatting, DOM
// building, probability bars, the request inspector, the key/settings modal, and the top bar.
// The parts of the chrome that need no DOM (nav links, theme preference, layers, Tab wrap) live in chrome.js.

import {
  FOCUSABLE,
  MAIN_ID,
  NAV_LINKS,
  THEMES,
  THEME_KEY,
  THEME_LABELS,
  applyTheme,
  createLayers,
  normalizeTheme,
  readTheme,
  trapFocus,
  writeTheme,
} from "./chrome.js";
import { HANDOFF_HASH, handoffFromTrace, writeHandoff } from "./handoff.js";

const TOKEN = document.querySelector('meta[name="jev-csrf"]')?.content || "";
let status = { configured: false };

export async function api(path, body) {
  const opts =
    body === undefined
      ? { headers: { "X-Jev-Token": TOKEN } }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Jev-Token": TOKEN },
          body: JSON.stringify(body),
        };
  const res = await fetch(path, opts);
  let parsed = true;
  const data = await res.json().catch(() => {
    parsed = false;
    return { error: "Invalid response from server" };
  });
  if (!res.ok || !parsed) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.reason = data.reason;
    err.data = data;
    if (res.status === 401 && data.jev_status === 401 && !status.configured)
      openSettings("Connect a key to make live calls.");
    else if (res.status === 403 && data.reason === "token") toast("Session changed. Reload the page.", "error");
    throw err;
  }
  if (body !== undefined && !path.startsWith("/api/status")) refreshStatusSoon();
  return data;
}

// ---------- formatting ----------
export const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
export const ms = (v) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${Math.round(v)} ms`);
export const money = (v) =>
  `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export function usd(v) {
  if (!v) return "$0";
  if (v < 0.0001) return `$${v.toFixed(7)}`;
  if (v < 0.01) return `$${v.toFixed(5)}`;
  return `$${v.toFixed(4)}`;
}
export const num = (v) => Number(v || 0).toLocaleString("en-US");

// ---------- DOM ----------
export function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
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
// A redraw keeps keyboard focus. When focus is inside `el`, the matching control in the new content takes it back
// (by id, data-id/data-key, name, or role and accessible text when no other control shares them, or for a toggle
// whose label flips, its place), with its caret when the text is unchanged. When the control is gone or can't be told
// apart from look-alikes, `el` itself holds focus instead of <body>, and the
// next redraw of `el` tries the control again (a button disabled while a call runs gets focus back when it returns).
// Redraws with focus outside `el` cost nothing. A caller's own .focus() after mount still wins.
export function mount(target, ...nodes) {
  const el = typeof target === "string" ? $(target) : target;
  const doc = el.ownerDocument;
  const active = doc?.activeElement;
  let key = null;
  if (!restoring && active && typeof el.contains === "function") {
    if (active === el) key = fallback?.el === el ? fallback.key : null;
    else if (el.contains(active)) key = focusKey(active, el);
  }
  el.replaceChildren(...nodes.flat(Infinity).filter(Boolean));
  if (key) restoreFocus(el, doc, active, key);
  return el;
}
// Whether focus fell out of the page content: on <body>, or on a container that mount() focused because the control
// that had focus is gone. Callers that pick a better control after a redraw check this rather than <body> alone.
export function focusLost() {
  const active = document.activeElement;
  return !active || active === document.body || active === fallback?.el;
}
let restoring = false;
let fallback = null; // { el, key }: the container holding focus for a control its last redraw removed
const ATTR_KEYS = ["data-id", "data-key"];
function focusSig(node) {
  if (node.id) return `#${node.id}`;
  const tag = node.tagName.toLowerCase();
  const attr = (name) => node.getAttribute(name) || "";
  for (const name of ATTR_KEYS) if (attr(name)) return `${tag}[${name}=${attr(name)}]`;
  const type = attr("type");
  if (attr("name")) return `${tag}[name=${attr("name")}]${/^(radio|checkbox)$/.test(type) ? `=${node.value}` : ""}`;
  const field = /^(input|select|textarea)$/.test(tag);
  const text = attr("aria-label") || attr("aria-labelledby") || attr("placeholder") || attr("title");
  const label = text || (field ? "" : node.textContent || "");
  return `${tag}|${attr("role")}|${type}|${label.replace(/\s+/g, " ").trim().slice(0, 120)}`;
}
function focusKey(node, root) {
  const tag = node.tagName?.toLowerCase();
  if (!tag || typeof root.querySelectorAll !== "function") return null;
  const sig = focusSig(node);
  // Only a control nothing else looks like is found again. Among look-alikes ("Label is right" on every row) a
  // position may name another row after a removal, even when a paged list keeps the count, so the container takes
  // focus instead.
  const unique = [...root.querySelectorAll(tag)].filter((n) => focusSig(n) === sig).length === 1;
  const key = { tag, sig, unique };
  // A toggle such as Collapse/Expand changes its own label: remember where it sits to find it again.
  if (isToggle(node)) {
    key.path = [];
    for (let at = node; at && at !== root; at = at.parentNode)
      key.path.unshift([...at.parentNode.children].indexOf(at));
  }
  if (typeof node.selectionStart === "number" && typeof node.value === "string")
    Object.assign(key, { value: node.value, start: node.selectionStart, end: node.selectionEnd });
  return key;
}
const isToggle = (node) => node.hasAttribute?.("aria-expanded") || node.hasAttribute?.("aria-pressed");
function atPath(root, key) {
  let at = root;
  for (const index of key.path || []) at = at?.children?.[index];
  return at && at !== root && at.tagName?.toLowerCase() === key.tag && isToggle(at) ? at : null;
}
function canFocus(node) {
  if (node.disabled === true || node.hidden === true) return false;
  return !node.closest?.("[hidden], [inert]");
}
function restoreFocus(el, doc, active, key) {
  // Someone else moved focus while the content changed (a layer, a handler): leave it there.
  const now = doc.activeElement;
  if (now && now !== el && now !== doc.body && now !== active && now.isConnected !== false) return;
  const kept = active !== el && active.isConnected !== false && el.contains(active);
  const matches = kept ? [] : [...el.querySelectorAll(key.tag)].filter((n) => focusSig(n) === key.sig);
  const found = kept ? active : (key.unique && matches.length === 1 ? matches[0] : null) || atPath(el, key);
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
export function debounce(fn, wait) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied");
  } catch {
    toast("Copy failed. Select the text and copy it manually.", "error");
  }
}

// ---------- theme ----------
// System, light or dark, shown through data-theme on <html> (app.css) and remembered in localStorage under
// THEME_KEY, which holds only that word. Applied as this module loads, before the page draws its content.
function themeStore() {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
let theme = readTheme(themeStore());
function showTheme() {
  if (document.documentElement) applyTheme(document.documentElement, theme);
}
showTheme();
export const themePreference = () => theme;
// Returns whether the browser will remember the choice; it applies to this page either way.
export function setTheme(preference) {
  theme = normalizeTheme(preference);
  showTheme();
  const kept = writeTheme(themeStore(), theme);
  window.dispatchEvent(new CustomEvent("jev:theme", { detail: theme }));
  return kept;
}
// A choice made in another tab of this browser shows here too.
if (typeof window !== "undefined" && window.addEventListener) {
  window.addEventListener("storage", (event) => {
    if (event.key !== THEME_KEY && event.key !== null) return;
    theme = readTheme(themeStore());
    showTheme();
    window.dispatchEvent(new CustomEvent("jev:theme", { detail: theme }));
  });
}

// ---------- layers: dialogs that Escape closes and that give focus back ----------
// The settings modal, the request inspector, the command palette and the keyboard help each register while open.
// Escape closes only the newest one, and closing a layer returns focus to whatever had it when the layer opened.
const layers = createLayers();
let escapeBound = false;
export function openLayer(name, close) {
  if (!escapeBound) {
    escapeBound = true;
    // Capture phase, so the newest layer closes before a handler under it sees the key.
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape" || event.isComposing || !layers.top()) return;
        event.preventDefault();
        event.stopPropagation();
        layers.closeTop();
      },
      true,
    );
  }
  const opener = document.activeElement || null;
  const release = layers.open(name, close);
  return () => {
    if (release() && opener && opener.isConnected !== false) opener.focus?.();
  };
}
export const openLayers = () => layers.names();

// Keep Tab and Shift+Tab inside an open dialog: call from its keydown handler.
export function trapTab(event, container) {
  if (event.key !== "Tab") return;
  const list = [...container.querySelectorAll(FOCUSABLE)].filter((node) => node.style?.display !== "none");
  const target = trapFocus(list, document.activeElement, event.shiftKey === true);
  if (!target) return;
  event.preventDefault();
  target.focus();
}

// ---------- icons (inline SVG, stroke = currentColor) ----------
const ICONS = {
  check: '<path d="M4 10.5l3.5 3.5L16 5.5"/>',
  shield: '<path d="M10 2.5l6 2.2v4.6c0 3.9-2.6 6.9-6 8.2-3.4-1.3-6-4.3-6-8.2V4.7z"/>',
  alert: '<path d="M10 3l7.5 13h-15z"/><path d="M10 8v3.5M10 14h.01"/>',
  stop: '<path d="M7 2.5h6L17.5 7v6L13 17.5H7L2.5 13V7z"/><path d="M7 7l6 6M13 7l-6 6"/>',
  hand: '<path d="M10 17.5a6 6 0 01-6-6V8.5a1.2 1.2 0 012.4 0V10M6.4 9V4.5a1.2 1.2 0 012.4 0V9M8.8 8.5V3.5a1.2 1.2 0 012.4 0v5M11.2 8.5V5a1.2 1.2 0 012.4 0v6.5a6 6 0 01-3.6 6"/>',
  minus: '<path d="M5 10h10"/>',
  bolt: '<path d="M11 2.5L4.5 11H10l-1 6.5L15.5 9H10z"/>',
  question: '<circle cx="10" cy="10" r="7.5"/><path d="M7.8 7.8a2.3 2.3 0 114 1.6c-.9.6-1.8 1-1.8 2.1M10 14h.01"/>',
  eye: '<path d="M1.8 10S4.8 4.5 10 4.5 18.2 10 18.2 10 15.2 15.5 10 15.5 1.8 10 1.8 10z"/><circle cx="10" cy="10" r="2.5"/>',
  x: '<path d="M5 5l10 10M15 5L5 15"/>',
  play: '<path d="M6 4l10 6-10 6z"/>',
  reset: '<path d="M3.5 10a6.5 6.5 0 106.5-6.5c-2 0-3.8.9-5 2.4"/><path d="M4.5 2.5v3.9h3.9"/>',
  money: '<rect x="2.5" y="5" width="15" height="10" rx="2"/><circle cx="10" cy="10" r="2.2"/>',
  calendar: '<rect x="3" y="4" width="14" height="13" rx="2"/><path d="M3 8h14M7 2.5v3M13 2.5v3"/>',
  list: '<path d="M7 5.5h10M7 10h10M7 14.5h10M3 5.5h.01M3 10h.01M3 14.5h.01"/>',
  box: '<path d="M10 2.5l7 3.5v8L10 17.5 3 14V6z"/><path d="M3 6l7 3.5L17 6M10 9.5v8"/>',
  send: '<path d="M17.5 2.5L9 11M17.5 2.5l-5 15-3.5-6.5L2.5 7.5z"/>',
  code: '<path d="M7 5l-4.5 5L7 15M13 5l4.5 5L13 15"/>',
  key: '<circle cx="6.5" cy="13.5" r="3.5"/><path d="M9 11l8-8M14 6l2.5 2.5M12 8l1.5 1.5"/>',
  arrow: '<path d="M4 10h12M11 5l5 5-5 5"/>',
  layers: '<path d="M10 2.5l7.5 4-7.5 4-7.5-4z"/><path d="M2.5 10l7.5 4 7.5-4M2.5 13.5l7.5 4 7.5-4"/>',
  search: '<circle cx="8.5" cy="8.5" r="5.5"/><path d="M13 13l4.5 4.5"/>',
  save: '<path d="M4 3h9l3 3v11H4z"/><path d="M7 3v4h5V3M7 17v-5h6v5"/>',
  trash: '<path d="M4 6h12M8 6V4h4v2M6 6l.8 11h6.4L14 6"/>',
  copy: '<rect x="7" y="7" width="10" height="10" rx="2"/><path d="M13 7V5a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2"/>',
  plus: '<path d="M10 4v12M4 10h12"/>',
  sparkle: '<path d="M10 2.5l1.8 5.2 5.2 1.8-5.2 1.8L10 16.5l-1.8-5.2L3 9.5l5.2-1.8z"/>',
  image:
    '<rect x="2.5" y="3.5" width="15" height="13" rx="2"/><circle cx="7" cy="8" r="1.6"/><path d="M17.5 13l-4-4-8 7.5"/>',
  upload: '<path d="M10 13V3.5M6 7.5l4-4 4 4M3.5 13v2.5a1 1 0 001 1h11a1 1 0 001-1V13"/>',
};
export function icon(name, cls = "icon") {
  const span = document.createElement("span");
  span.innerHTML = `<svg class="${cls}" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
  return span.firstChild;
}

// Status always ships with an icon + label, never color alone.
const STATUS = {
  safe: ["good", "check", "Safe"],
  review: ["warning", "eye", "Review"],
  quarantine: ["critical", "stop", "Quarantine"],
  execute: ["good", "bolt", "Auto-run"],
  confirm: ["warning", "hand", "Needs confirmation"],
  clarify: ["info", "question", "Needs clarification"],
  reject: ["critical", "stop", "Blocked by policy"],
  none: ["", "minus", "No action"],
  handled: ["good", "check", "Handled"],
  needs_you: ["warning", "hand", "Needs you"],
  ignored: ["", "minus", "Ignored"],
  answered: ["good", "check", "Answered here"],
  partial: ["warning", "eye", "Partly addressed"],
  absent: ["critical", "minus", "Not in document"],
  pass: ["good", "check", "Pass"],
  fail: ["critical", "x", "Fail"],
  unchecked: ["", "minus", "No expectation"],
  approve: ["good", "check", "Approve automatically"],
  retake: ["info", "image", "Ask for another photo"],
  escalate: ["critical", "alert", "Escalate"],
  moderate: ["info", "eye", "Hold for moderation"],
  reply: ["warning", "hand", "A person replies"],
  thank: ["good", "check", "Thank-you template"],
  log: ["", "list", "Log only"],
};
export function statusBadge(kind, label, extra = "") {
  const [tone, ic, text] = STATUS[kind] || ["", "minus", kind];
  return h("span", { class: `badge ${tone} ${extra}` }, icon(ic), label || text);
}

// ---------- probability visuals ----------
export function barRow(label, p, { top = false, title = null, valueText = null } = {}) {
  const fill = h("i");
  const row = h(
    "div",
    { class: `bar-row${top ? " top" : ""}`, title: title || `${label}: ${pct(p, 1)}` },
    h("span", { class: "lbl" }, label),
    h("div", { class: "bar" }, fill),
    h("span", { class: "val" }, valueText ?? pct(p)),
  );
  requestAnimationFrame(() => {
    fill.style.width = `${Math.max(0, Math.min(1, p)) * 100}%`;
  });
  return row;
}

export function choiceBars(answer, labels = {}, limit = 6) {
  const entries = Object.entries(answer.probabilities || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
  return h(
    "div",
    { class: "bars" },
    entries.map(([k, p], i) => barRow(labels[k] || k, p, { top: i === 0 })),
  );
}

// One answer of any type, rendered as a card. Used by the playground, Workbench, and tests.
export function answerCard(qid, answer, question = null) {
  const type = answer.type;
  let big,
    body,
    title = "";
  if (question)
    title = typeof question.instructions === "string" ? question.instructions : JSON.stringify(question.instructions);
  if (type === "choice") {
    big = String(answer.choice).replace(/_/g, " ");
    body = choiceBars(answer, {}, 4);
  } else if (type === "score") {
    const levels = Object.keys(answer.legend || {}).length - 1;
    big = `${answer.score.toFixed(2)} / ${levels}`;
    body = h(
      "div",
      { class: "bars" },
      Object.entries(answer.legend || {}).map(([lvl, text]) => {
        const label = typeof text === "string" ? text.split(":")[0] : JSON.stringify(text);
        return barRow(label, answer.probabilities?.[lvl] ?? 0, {
          top: Math.round(answer.score) === Number(lvl),
          title: typeof text === "string" ? text : label,
        });
      }),
    );
  } else if (type === "box") {
    const b = answer.box || {};
    big = `${pct(b.right - b.left)} × ${pct(b.bottom - b.top)}`;
    body = h(
      "div",
      { class: "box-edges mono" },
      ["left", "top", "right", "bottom"].map((k) => h("span", {}, h("i", {}, k), (b[k] ?? 0).toFixed(3))),
    );
  } else {
    big = pct(answer.noul, 1);
    body = h("div", { class: "bars" }, barRow("P(yes)", answer.noul, { top: true }));
  }
  return h(
    "div",
    { class: "ans pop" },
    h("div", { class: "t" }, h("span", { class: "typ" }, type), h("code", {}, qid)),
    title
      ? h(
          "div",
          { class: "muted", style: { fontSize: "12px" }, title },
          title.length > 110 ? title.slice(0, 109) + "…" : title,
        )
      : null,
    h("div", { class: "big" }, big),
    body,
    type !== "noul"
      ? h("div", { class: "faint", style: { fontSize: "11.5px" } }, `confidence ${pct(answer.confidence)}`)
      : null,
  );
}

// ---------- images ----------
// TypeSafe accepts PNG or JPEG, 280 to 1568 pixels per side, rotated upright (https://docs.typesafe.ai/images).
export const IMAGE_LIMITS = { min: 280, max: 1568 };

// Resize a picked file into the accepted range and re-encode it as a baseline JPEG. Browsers apply
// EXIF orientation when decoding, so the pixels that reach the model are upright.
export async function prepareImage(file) {
  if (!file.type.startsWith("image/")) throw new Error("Choose a PNG or JPEG image.");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  const { min, max } = IMAGE_LIMITS;
  let scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  if (Math.min(bitmap.width, bitmap.height) * scale < min) scale = min / Math.min(bitmap.width, bitmap.height);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  if (width > max || height > max)
    throw new Error(`That image is too narrow: each side must fit between ${min} and ${max} pixels after resizing.`);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  const url = canvas.toDataURL("image/jpeg", 0.88);
  return { format: "jpg", data_base64: url.split(",")[1], width, height, url, name: file.name };
}

// A picture with optional boxes drawn over it. Box edges are fractions of width and height.
export function photoView(url, boxes = [], { alt = "", caption = null } = {}) {
  const frame = h("div", { class: "photo" }, h("img", { src: url, alt }));
  for (const b of boxes.filter(Boolean)) {
    const e = b.box;
    frame.append(
      h(
        "div",
        {
          class: `photo-box${b.dashed ? " dashed" : ""}`,
          style: {
            left: pct(e.left, 2),
            top: pct(e.top, 2),
            width: pct(e.right - e.left, 2),
            height: pct(e.bottom - e.top, 2),
          },
        },
        b.label ? h("span", {}, b.label) : null,
      ),
    );
  }
  return caption ? h("figure", { class: "photo-fig" }, frame, h("figcaption", { class: "faint" }, caption)) : frame;
}

// ---------- JSON inspector ----------
function highlight(json) {
  const esc = json.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return esc.replace(
    /("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (m) => {
      let cls = "j-num";
      if (/^"/.test(m)) cls = /:$/.test(m) ? "j-key" : "j-str";
      else if (/true|false|null/.test(m)) cls = "j-lit";
      return `<span class="${cls}">${m}</span>`;
    },
  );
}

// Put the inspected request in the Workbench's Build tab, in a new tab so the demo keeps its place.
async function openInWorkbench() {
  let id;
  try {
    id = writeHandoff(localStorage, await handoffFromTrace(drawer.current, drawer.source, drawer.uploads));
  } catch (e) {
    return toast(e.message, "error");
  }
  const url = `/workbench${HANDOFF_HASH}${id}`;
  if (!window.open(url, "_blank")) location.href = url;
}

let drawer;
// `source` names the page in the Workbench (default: the title before " · "). `uploads` holds the base64 of
// pictures this page uploaded, since the trace leaves their bytes out; Open in Workbench needs them.
export function inspect(trace, title = "Jev request", { source = null, uploads = [] } = {}) {
  if (!drawer) {
    const tabs = ["request", "response"].map((t) =>
      h("button", { class: "tab", "data-tab": t, "aria-pressed": "false" }, t === "request" ? "Request" : "Response"),
    );
    const meta = h("div", { class: "stat-row" });
    const heading = h("h3");
    const pre = h("pre", { tabindex: "0", role: "region", "aria-label": "Request and response JSON" });
    const backdrop = h("div", { class: "drawer-backdrop", onclick: () => close() });
    const copyBtn = h(
      "button",
      {
        class: "btn ghost sm",
        title: "Copy JSON",
        onclick: () => copyText(JSON.stringify(drawer.current[drawer.which], null, 2)),
      },
      icon("copy"),
    );
    const workbenchBtn = h(
      "button",
      {
        class: "btn sm",
        title: "Edit and rerun this request in the Workbench, in a new tab. Its answers stay here.",
        onclick: () => openInWorkbench(),
      },
      icon("arrow"),
      "Open in Workbench",
    );
    const closeBtn = h("button", { class: "btn ghost sm", onclick: () => close(), "aria-label": "Close" }, icon("x"));
    // Closed, the drawer is inert: it sits off screen, so nothing in it may take focus or be read out.
    const panel = h(
      "aside",
      {
        class: "drawer",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "Request inspector",
        inert: true,
        onkeydown: (e) => trapTab(e, panel),
      },
      h(
        "div",
        { class: "panel-head" },
        icon("code"),
        heading,
        h("div", { class: "spacer" }),
        h("div", { class: "tabs" }, tabs),
        workbenchBtn,
        copyBtn,
        closeBtn,
      ),
      h("div", { style: { padding: "12px 18px", borderBottom: "1px solid var(--line)" } }, meta),
      pre,
    );
    document.body.append(backdrop, panel);
    let release = null;
    // Escape (through the layer), the backdrop and the Close button all end here; focus goes back to the opener.
    const close = () => {
      if (!release) return;
      panel.classList.remove("open");
      backdrop.classList.remove("open");
      panel.setAttribute("inert", "");
      const done = release;
      release = null;
      done();
    };
    const open = () => {
      if (!release) release = openLayer("inspector", close);
      panel.removeAttribute("inert");
      panel.classList.add("open");
      backdrop.classList.add("open");
      closeBtn.focus();
    };
    drawer = {
      pre,
      tabs,
      meta,
      heading,
      panel,
      backdrop,
      workbenchBtn,
      open,
      close,
      current: null,
      which: "request",
      source: "",
      uploads: [],
    };
    tabs.forEach((t) => t.addEventListener("click", () => show(t.getAttribute("data-tab"))));
    function show(which) {
      drawer.which = which;
      tabs.forEach((t) => {
        const on = t.getAttribute("data-tab") === which;
        t.classList.toggle("active", on);
        t.setAttribute("aria-pressed", on ? "true" : "false");
      });
      pre.innerHTML = highlight(JSON.stringify(drawer.current[which], null, 2));
      pre.scrollTop = 0;
    }
    drawer.show = show;
  }
  drawer.current = trace;
  drawer.heading.textContent = title;
  drawer.source = source || title.split(" · ")[0];
  drawer.uploads = uploads;
  drawer.workbenchBtn.style.display = location.pathname === "/workbench" || !trace?.request?.questions ? "none" : "";
  const m = trace.meta || {};
  mount(
    drawer.meta,
    stat("model", m.model),
    stat("questions", m.question_count),
    stat("latency", ms(m.latency_ms)),
    stat("input tokens", num(m.input_tokens)),
    stat("cost", usd(m.cost_usd), true),
  );
  drawer.show("request");
  drawer.open();
}
export function closeInspector() {
  drawer?.close();
}

export function stat(k, v, accent = false) {
  return h("span", { class: `stat${accent ? " accent" : ""}` }, k, h("b", {}, v));
}

export function callStats(meta, onInspect, calls = 1) {
  return h(
    "div",
    { class: "stat-row" },
    stat(`${calls} call${calls > 1 ? "s" : ""}`, `${meta.question_count} questions`),
    stat("latency", ms(meta.latency_ms), true),
    stat("tokens", num(meta.input_tokens)),
    stat("cost", usd(meta.cost_usd)),
    onInspect && h("button", { class: "btn sm ghost", onclick: onInspect }, icon("code"), "Inspect JSON"),
  );
}

// ---------- toast ----------
// Toasts are announced: the host is a polite live region that reads each new toast by itself, and an error toast
// is an alert, which interrupts. initChrome() adds the host up front, since a region added together with its
// first message is often not read out.
function toastHost() {
  let host = $(".toast-host");
  if (!host) {
    host = h("div", { class: "toast-host", role: "status", "aria-live": "polite", "aria-atomic": "false" });
    document.body.append(host);
  }
  return host;
}
// Rapid actions must not stack a column of toasts over the page: the same message again restarts the timer of the one
// already shown (in place, so it isn't announced twice), and past TOAST_LIMIT the oldest notice goes first, then the
// oldest error.
const TOAST_LIMIT = 3;
const toastTimers = new WeakMap();
export function toast(message, kind = "") {
  const host = toastHost();
  const text = String(message);
  const shown = [...host.children];
  const kindOf = (el) => el.getAttribute("data-kind");
  let t = shown.find((el) => kindOf(el) === kind && el.textContent === text);
  if (!t) {
    t = h("div", { class: `toast pop ${kind}`, role: kind === "error" ? "alert" : null, "data-kind": kind }, text);
    host.append(t);
    const rest = [...host.children];
    while (rest.length > TOAST_LIMIT) {
      const old = rest.find((el) => el !== t && kindOf(el) !== "error") || rest[0];
      clearTimeout(toastTimers.get(old));
      old.remove();
      rest.splice(rest.indexOf(old), 1);
    }
  }
  clearTimeout(toastTimers.get(t));
  toastTimers.set(
    t,
    setTimeout(() => t.remove(), kind === "error" ? 7000 : 3200),
  );
}

// ---------- status pill + settings modal ----------
export function currentStatus() {
  return status;
}

export async function refreshStatus() {
  const before = status;
  try {
    const received = await api("/api/status");
    // A model or key change may have published newer status while this request was in flight.
    if (status !== before) return status;
    status = received;
    renderPill();
    window.dispatchEvent(new CustomEvent("jev:status", { detail: status }));
  } catch (e) {
    console.error(e);
  }
  return status;
}
const refreshStatusSoon = debounce(refreshStatus, 350);

function renderPill() {
  const pill = $("#key-pill");
  if (!pill) return;
  pill.classList.toggle("ok", status.configured);
  const s = status.spend || {};
  const parts = status.configured
    ? [
        h("span", { class: "dot" }),
        `${status.model}`,
        h("span", { class: "sep" }),
        `${usd(s.spent_usd)} · ${num(s.live_calls)} live`,
      ]
    : [h("span", { class: "dot" }), "Connect API key"];
  mount(pill, ...parts);
}

let modalOpen = false;
export function openSettings(reason = "") {
  if (modalOpen) return;
  modalOpen = true;
  const env = status.env || {};
  const s = status.spend || {};
  const input = h("input", {
    class: "input mono",
    type: "password",
    "aria-label": "TypeSafe API key",
    placeholder: "paste your TypeSafe API key",
    autocomplete: "new-password",
    spellcheck: "false",
  });
  const save = h("input", { type: "checkbox", checked: env.can_save });
  if (!env.can_save) save.disabled = true;
  const error = h(
    "p",
    { role: "alert", style: { color: "var(--critical-text)", minHeight: "18px", fontSize: "12.5px" } },
    reason,
  );
  const connect = h("button", { class: "btn primary" }, icon("key"), "Validate & connect");
  const wrap = h("div", {
    class: "modal-wrap",
    onclick: (e) => {
      if (e.target === wrap) close();
    },
    onkeydown: (e) => trapTab(e, wrap),
  });
  const closeBtn = h("button", { class: "btn ghost", onclick: () => close() }, "Close");
  // Registered before the modal takes focus, so closing it (Escape included) returns focus to what opened it.
  const release = openLayer("settings", () => close());
  const replaceable = !status.configured || status.key_source === "memory";

  const sourceText = {
    env: "the TYPESAFE_API_KEY environment variable",
    file: ".env in the project folder",
    memory: "this server's memory (until restart)",
  }[status.key_source];
  const keySection = h(
    "div",
    { class: "grid", style: { gap: "10px" } },
    status.configured
      ? h(
          "div",
          { class: "callout good" },
          icon("check"),
          h(
            "div",
            {},
            h("b", {}, "Connected"),
            h("div", { class: "muted" }, `Key loaded from ${sourceText}. It is never sent to the browser.`),
          ),
        )
      : h(
          "div",
          { class: "callout" },
          icon("key"),
          h(
            "div",
            {},
            h("b", {}, "No key yet"),
            h(
              "div",
              { class: "muted" },
              "Create one at ",
              h(
                "a",
                { href: "https://console.typesafe.ai/settings/keys", target: "_blank", rel: "noopener" },
                "console.typesafe.ai",
              ),
              ", paste it here, and it is validated against TypeSafe before anything is stored.",
            ),
          ),
        ),
    replaceable ? input : null,
    replaceable
      ? h(
          "label",
          { class: "toggle", style: { alignItems: "flex-start" } },
          save,
          h("span", { class: "track", style: { marginTop: "2px", flex: "none" } }),
          h(
            "span",
            {},
            "Save to ",
            h("code", {}, ".env"),
            " in the project folder so it survives restarts",
            h(
              "div",
              { class: "faint", style: { fontSize: "11.5px", marginTop: "2px" } },
              env.can_save
                ? "Written with owner-only permissions (0600) to a file that is gitignored and not tracked by git. The key never leaves this machine."
                : `Disabled: ${(env.problems || []).join(" ")}`,
            ),
          ),
        )
      : null,
    !replaceable && status.key_source === "file" && env.perms_ok === false
      ? h(
          "div",
          { class: "callout" },
          icon("alert"),
          h(
            "div",
            {},
            h("b", {}, ".env is readable by other users"),
            h("div", { class: "muted" }, "Run ", h("code", {}, "chmod 600 .env"), " to make it owner-only."),
          ),
        )
      : null,
    error,
    h(
      "div",
      { style: { display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" } },
      status.configured
        ? h(
            "button",
            { class: "btn danger", onclick: forget },
            icon("trash"),
            status.key_source === "file"
              ? "Forget key (remove from .env)"
              : status.key_source === "env"
                ? "Ignore env key for this run"
                : "Forget key",
          )
        : null,
      closeBtn,
      replaceable ? connect : null,
    ),
  );

  const budgetPct = s.budget_usd ? Math.min(1, s.spent_usd / s.budget_usd) : 0;
  const spendSection = h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Spend guard · this server run"),
    h(
      "div",
      { class: "meter" },
      h("i", { style: { width: pct(budgetPct, 1), background: budgetPct > 0.8 ? "var(--warning)" : "var(--series)" } }),
    ),
    h(
      "div",
      { class: "muted", style: { fontSize: "12.5px" } },
      `${usd(s.spent_usd)} of a ${money(s.budget_usd)} budget · ${num(s.live_calls)} live calls · ${num(s.input_tokens)} input tokens · local cap ${s.rpm}/min. Change with `,
      h("code", {}, "JEV_LAB_BUDGET_USD"),
      " and ",
      h("code", {}, "JEV_LAB_RPM"),
      ".",
    ),
  );

  const modelSection = status.configured ? modelPicker() : null;

  mount(
    wrap,
    h(
      "div",
      {
        class: "panel modal pop",
        role: "dialog",
        "aria-modal": "true",
        "aria-labelledby": "settings-title",
        style: { width: "min(600px, 100%)", maxHeight: "92vh", overflow: "auto" },
      },
      h(
        "div",
        { class: "panel-head" },
        icon("key"),
        h("h3", { id: "settings-title" }, "API key & safety"),
        h("div", { class: "spacer" }),
        h("span", { class: "faint", style: { fontSize: "12px" } }, status.backend),
      ),
      h(
        "div",
        { class: "panel-body grid", style: { gap: "18px" } },
        keySection,
        modelSection,
        spendSection,
        themePicker(),
      ),
    ),
  );

  function close() {
    if (!wrap.isConnected) return;
    wrap.remove();
    modalOpen = false;
    release();
  }
  async function submit() {
    if (connect.disabled) return;
    if (!input.value.trim()) {
      error.textContent = "Enter a TypeSafe API key.";
      input.focus();
      return;
    }
    connect.disabled = true;
    error.textContent = "";
    try {
      const res = await api("/api/key", { key: input.value, save: save.checked && !save.disabled });
      status = res;
      renderPill();
      close();
      const names = (res.models || []).map((m) => m.name).join(", ");
      toast(res.saved ? `Connected and saved to .env · ${names}` : `Connected for this run · ${names}`);
      if (res.save_error) toast(`Not saved to .env: ${res.save_error}`, "error");
      window.dispatchEvent(new CustomEvent("jev:key"));
      window.dispatchEvent(new CustomEvent("jev:status", { detail: status }));
    } catch (e) {
      error.textContent = e.message;
    } finally {
      connect.disabled = false;
    }
  }
  async function forget() {
    try {
      status = await api("/api/key/forget", {});
      renderPill();
      close();
      toast(status.removed_from_file ? "Key removed from .env and from memory" : "Key removed from memory");
      window.dispatchEvent(new CustomEvent("jev:status", { detail: status }));
    } catch (e) {
      error.textContent = e.message;
    }
  }
  connect.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) submit();
  });
  document.body.append(wrap);
  // The key field when there is one to fill in; otherwise Close, so focus is always inside the dialog.
  (replaceable ? input : closeBtn).focus();
}
// System, light or dark for this browser. Each button shows whether it is the current choice.
function themePicker() {
  const buttons = THEMES.map((name) =>
    h(
      "button",
      {
        class: "chip",
        type: "button",
        "data-theme-choice": name,
        onclick: () => {
          setTheme(name);
          sync();
        },
      },
      THEME_LABELS[name],
    ),
  );
  // A choice made elsewhere while the dialog is open (the command palette, another tab) shows here too; the
  // listener goes away with the dialog.
  const follow = () => {
    if (buttons[0].isConnected === false) window.removeEventListener("jev:theme", follow);
    else sync();
  };
  window.addEventListener("jev:theme", follow);
  function sync() {
    buttons.forEach((button, index) => {
      const on = THEMES[index] === theme;
      button.classList.toggle("active", on);
      button.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  sync();
  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Appearance · this browser"),
    h("div", { class: "chips", role: "group", "aria-label": "Theme" }, buttons),
    h(
      "div",
      { class: "faint", style: { fontSize: "11.5px" } },
      "System follows your device. The choice is remembered in this browser only, and nothing else is stored with it.",
    ),
  );
}

// Choose the model for this server run. The list comes from GET /v1/models for the connected key.
function modelPicker() {
  const select = h(
    "select",
    { class: "input", "aria-label": "Model" },
    h("option", { value: status.model }, status.model),
  );
  const note = h("div", { class: "faint", style: { fontSize: "11.5px" } }, "Loading the models this key can use…");
  const describe = () => {
    const box = status.supports_box
      ? "Answers Box questions."
      : "Box questions need Jev 1.14 or later: pick jev-latest, or set TYPESAFE_DEFAULT_MODEL to jev-1.14.0.";
    const source =
      status.model_source === "selected"
        ? `Selected for this run; restarting returns to ${status.default_model}.`
        : "From TYPESAFE_DEFAULT_MODEL (or the default).";
    note.textContent = `${source} ${box}`;
  };
  api("/api/models")
    .then((res) => {
      const names = (res.models || []).map((m) => m.name);
      if (!names.includes(status.model)) names.unshift(status.model);
      mount(
        select,
        names.map((n) => {
          const m = (res.models || []).find((x) => x.name === n);
          return h("option", { value: n, selected: n === status.model }, m ? `${n} · ${m.release_date}` : n);
        }),
      );
      describe();
    })
    .catch((e) => {
      note.textContent = `Could not list models: ${e.message}`;
    });
  let switchingTo = null;
  select.addEventListener("change", async () => {
    if (switchingTo !== null) {
      select.value = switchingTo;
      return;
    }
    switchingTo = select.value;
    select.setAttribute("aria-busy", "true");
    try {
      status = await api("/api/model", { model: select.value });
      renderPill();
      describe();
      toast(`Using ${status.model}`);
      window.dispatchEvent(new CustomEvent("jev:status", { detail: status }));
    } catch (e) {
      select.value = status.model;
      note.textContent = e.message;
    } finally {
      switchingTo = null;
      select.removeAttribute("aria-busy");
    }
  });
  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h("div", { class: "section-label" }, "Model · this server run"),
    select,
    note,
  );
}

// ---------- nav ----------
// Move focus to the page's <main>, past the top bar. Returns false on a page without one.
export function focusMain() {
  const main = $("main");
  if (!main) return false;
  main.focus();
  main.scrollIntoView?.({ block: "start" });
  return true;
}

export async function initChrome(active) {
  // The skip link is the first thing Tab reaches. It focuses <main> itself instead of following its href, so the
  // location hash (the Workbench's tab) is left alone.
  const main = $("main");
  if (main) {
    if (!main.id) main.id = MAIN_ID;
    main.setAttribute("tabindex", "-1");
  }
  const skip = h(
    "a",
    {
      class: "skip-link",
      href: `#${main?.id || MAIN_ID}`,
      onclick: (e) => {
        e.preventDefault();
        focusMain();
      },
    },
    "Skip to content",
  );
  const keyPill = h(
    "button",
    {
      id: "key-pill",
      class: "key-pill",
      disabled: true,
      onclick: () => openSettings(),
      title: "API key and spend settings",
    },
    h("span", { class: "dot" }),
    "Checking…",
  );
  const bar = h(
    "header",
    { class: "topbar" },
    h(
      "a",
      { class: "brand", href: "/" },
      h("span", { class: "brand-mark" }, "J"),
      "Jev Lab",
      h("small", {}, "TypeSafe System One"),
    ),
    h(
      "nav",
      { class: "nav", "aria-label": "Demos" },
      NAV_LINKS.map(([href, label]) =>
        h(
          "a",
          { href, class: href === active ? "active" : "", "aria-current": href === active ? "page" : null },
          label,
        ),
      ),
    ),
    h("div", { class: "spacer" }),
    keyPill,
  );
  document.body.prepend(skip, bar);
  toastHost();
  const initial = await refreshStatus();
  keyPill.disabled = false;
  return initial;
}

export function handleError(e) {
  console.error(e);
  if (e.status !== 401 && e.status !== 403) toast(e.message, "error");
}
