// Controls the Bulk panels share: the label picker, which rescores the results when a label changes, and the
// disclosure that holds a row's less used actions.
import { h } from "./dom.js";
import { toast } from "./toast.js";
import { W } from "./workbench-state.js";
import { answerClasses, labelText, labelValue, recalibrate } from "./workbench-calibrate.js";
import { repolicy } from "./workbench-policy.js";
import { render } from "./workbench.js";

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

// A label picker for one row and question. Changing it rescores everything that reads labels.
export function labelSelect(r, qid) {
  const b = W.bulk;
  const result = b.result;
  const answer = r.answers?.[qid];
  if (!answer) return null;
  if (answer.type === "box") {
    // a Box label is four edges, written in the row's "_expect"
    const label = b.labels[r.index]?.[qid];
    return label && typeof label === "object"
      ? h(
          "span",
          { class: "mono faint text-xs" },
          ["left", "top", "right", "bottom"].map((k) => Number(label[k]).toFixed(2)).join(" "),
        )
      : null;
  }
  const current = labelText(b.labels[r.index]?.[qid], answer.type);
  const classes = answerClasses(answer);
  const extra =
    current && !classes.includes(current)
      ? [h("option", { value: current, selected: true }, `${current} (invalid)`)]
      : [];
  const sel = h(
    "select",
    { class: "input label-sel", "aria-label": `Label for row ${r.index + 1}` },
    h("option", { value: "", selected: !current }, "—"),
    classes.map((c) =>
      h(
        "option",
        { value: c, selected: c === current },
        answer.type === "score" ? `${c} · ${String(answer.legend?.[c] ?? "").slice(0, 32)}` : c,
      ),
    ),
    extra,
  );
  sel.addEventListener("change", async () => {
    // A new run may be scoring its answers while the previous table is still on screen.
    if (b.result !== result) return toast("The results changed. Check the row and edit its label again.", "error");
    const value = labelValue(sel.value, answer.type);
    const labels = { ...(b.labels[r.index] || {}) };
    if (value === null) delete labels[qid];
    else labels[qid] = value;
    b.labels = { ...b.labels, [r.index]: labels };
    b.review.kept.delete(`${r.index}:${qid}`); // a changed label is checked afresh
    b.labelsDirty = true;
    await Promise.all([recalibrate(), repolicy()]);
    render();
  });
  return sel;
}
