// Chart and interval controls shared by Calibrate, Policy, and Compare.
import { h } from "./dom.js";
import { pct } from "./format.js";
import { render } from "./workbench.js";

const SVGNS = "http://www.w3.org/2000/svg";
export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) node.setAttribute(k, v);
  for (const c of children.flat(Infinity))
    if (c !== null && c !== undefined && c !== false)
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return node;
}
export const SIGNALS = { confidence: "confidence", top_probability: "top probability" };
// What must reach a target accuracy: the accuracy measured on these rows, or its 95% lower bound (jev/calibrate.py).
const BOUNDS = { estimate: "targets on these rows", lower: "targets at 95% confidence" };

export function boundSelect(state, onChange) {
  const sel = h(
    "select",
    { class: "input", "aria-label": "What must reach a target accuracy" },
    Object.entries(BOUNDS).map(([k, label]) => h("option", { value: k, selected: k === state.bound }, label)),
  );
  sel.addEventListener("change", async () => {
    state.bound = sel.value;
    await onChange();
    render();
  });
  return sel;
}
// The question a report reads. `labeled` holds the question ids that have labels.
export function questionSelect(state, qids, labeled, name, onChange) {
  const sel = h(
    "select",
    { class: "input", "aria-label": name },
    qids.map((q) => h("option", { value: q, selected: q === state.qid }, labeled.has(q) ? q : `${q} (no labels)`)),
  );
  sel.addEventListener("change", async () => {
    state.qid = sel.value;
    await onChange();
    render();
  });
  return sel;
}
// The answer signal a gate reads.
export function signalSelect(state, name, onChange) {
  const sel = h(
    "select",
    { class: "input", "aria-label": name },
    Object.entries(SIGNALS).map(([k, label]) =>
      h("option", { value: k, selected: k === state.signal }, `gate on ${label}`),
    ),
  );
  sel.addEventListener("change", async () => {
    state.signal = sel.value;
    await onChange();
    render();
  });
  return sel;
}
// The horizontal accuracy lines and the share labels under Compare's charts, for a chart W_ wide and H_ high with margins m.
export function accuracyAxes(W_, H_, m, x, y, y0) {
  return [
    [y0, (y0 + 1) / 2, 1].map((v) => [
      svg("line", { x1: m.l, x2: W_ - m.r, y1: y(v), y2: y(v), class: "cal-grid" }),
      svg("text", { x: m.l - 8, y: y(v) + 3.5, "text-anchor": "end", class: "cal-axis" }, pct(v)),
    ]),
    [0, 0.25, 0.5, 0.75, 1].map((v) =>
      svg("text", { x: x(v), y: H_ - m.b + 16, "text-anchor": "middle", class: "cal-axis" }, pct(v)),
    ),
  ];
}
// A 95% interval as "81–97%", or "" when there is nothing to measure.
export const interval = (lo, hi) => (lo === null || lo === undefined ? "" : `${pct(lo)}–${pct(hi)}`);
export const withCI = (value, lo, hi) =>
  lo === null || lo === undefined
    ? value
    : [value, h("span", { class: "ci", title: "95% interval" }, ` ${interval(lo, hi)}`)];
