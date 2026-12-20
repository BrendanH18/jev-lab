// Icons, and the labels built with them: status badges and a call's figures.
import { h } from "./dom.js";
import { ms, num, usd } from "./format.js";

// Line icons, each one path on a 20-unit grid in the text color.
const ICONS = {
  check: "M4 10.5l3.5 3.5L16 5.5",
  shield: "M10 2.5l6 2.2v4.6c0 3.9-2.6 6.9-6 8.2-3.4-1.3-6-4.3-6-8.2V4.7z",
  alert: "M10 3l7.5 13h-15zM10 8v3.5M10 14h.01",
  stop: "M7 2.5h6L17.5 7v6L13 17.5H7L2.5 13V7zM7 7l6 6M13 7l-6 6",
  hand: "M10 17.5a6 6 0 01-6-6V8.5a1.2 1.2 0 012.4 0V10M6.4 9V4.5a1.2 1.2 0 012.4 0V9M8.8 8.5V3.5a1.2 1.2 0 012.4 0v5M11.2 8.5V5a1.2 1.2 0 012.4 0v6.5a6 6 0 01-3.6 6",
  minus: "M5 10h10",
  bolt: "M11 2.5L4.5 11H10l-1 6.5L15.5 9H10z",
  question: "M2.5 10a7.5 7.5 0 1015 0a7.5 7.5 0 10-15 0zM7.8 7.8a2.3 2.3 0 114 1.6c-.9.6-1.8 1-1.8 2.1M10 14h.01",
  eye: "M1.8 10S4.8 4.5 10 4.5 18.2 10 18.2 10 15.2 15.5 10 15.5 1.8 10 1.8 10zM7.5 10a2.5 2.5 0 105 0a2.5 2.5 0 10-5 0z",
  x: "M5 5l10 10M15 5L5 15",
  play: "M6 4l10 6-10 6z",
  reset: "M3.5 10a6.5 6.5 0 106.5-6.5c-2 0-3.8.9-5 2.4M4.5 2.5v3.9h3.9",
  money:
    "M4.5 5h11a2 2 0 012 2v6a2 2 0 01-2 2h-11a2 2 0 01-2-2v-6a2 2 0 012-2zM7.8 10a2.2 2.2 0 104.4 0a2.2 2.2 0 10-4.4 0z",
  calendar: "M5 4h10a2 2 0 012 2v9a2 2 0 01-2 2h-10a2 2 0 01-2-2v-9a2 2 0 012-2zM3 8h14M7 2.5v3M13 2.5v3",
  list: "M7 5.5h10M7 10h10M7 14.5h10M3 5.5h.01M3 10h.01M3 14.5h.01",
  box: "M10 2.5l7 3.5v8L10 17.5 3 14V6zM3 6l7 3.5L17 6M10 9.5v8",
  send: "M17.5 2.5L9 11M17.5 2.5l-5 15-3.5-6.5L2.5 7.5z",
  code: "M7 5l-4.5 5L7 15M13 5l4.5 5L13 15",
  key: "M3 13.5a3.5 3.5 0 107 0a3.5 3.5 0 10-7 0zM9 11l8-8M14 6l2.5 2.5M12 8l1.5 1.5",
  arrow: "M4 10h12M11 5l5 5-5 5",
  layers: "M10 2.5l7.5 4-7.5 4-7.5-4zM2.5 10l7.5 4 7.5-4M2.5 13.5l7.5 4 7.5-4",
  search: "M3 8.5a5.5 5.5 0 1011 0a5.5 5.5 0 10-11 0zM13 13l4.5 4.5",
  save: "M4 3h9l3 3v11H4zM7 3v4h5V3M7 17v-5h6v5",
  trash: "M4 6h12M8 6V4h4v2M6 6l.8 11h6.4L14 6",
  copy: "M9 7h6a2 2 0 012 2v6a2 2 0 01-2 2h-6a2 2 0 01-2-2v-6a2 2 0 012-2zM13 7V5a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2",
  plus: "M10 4v12M4 10h12",
  sparkle: "M10 2.5l1.8 5.2 5.2 1.8-5.2 1.8L10 16.5l-1.8-5.2L3 9.5l5.2-1.8z",
  image:
    "M4.5 3.5h11a2 2 0 012 2v9a2 2 0 01-2 2h-11a2 2 0 01-2-2v-9a2 2 0 012-2zM5.4 8a1.6 1.6 0 103.2 0a1.6 1.6 0 10-3.2 0zM17.5 13l-4-4-8 7.5",
  upload: "M10 13V3.5M6 7.5l4-4 4 4M3.5 13v2.5a1 1 0 001 1h11a1 1 0 001-1V13",
};
const SVG = "http://www.w3.org/2000/svg";
const ATTRS = {
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.7",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
  "aria-hidden": "true",
};
export function icon(name, cls = "icon") {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", cls);
  for (const [key, value] of Object.entries(ATTRS)) svg.setAttribute(key, value);
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", ICONS[name] || "");
  svg.append(path);
  return svg;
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
