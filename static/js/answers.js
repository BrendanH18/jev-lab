// Model answers as probability bars and cards.
import { h } from "./dom.js";
import { pct } from "./format.js";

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
    title ? h("div", { class: "muted text-xs", title }, title.length > 110 ? `${title.slice(0, 109)}…` : title) : null,
    h("div", { class: "big" }, big),
    body,
    type !== "noul" ? h("div", { class: "faint text-xs" }, `confidence ${pct(answer.confidence)}`) : null,
  );
}
