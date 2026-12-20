// Identical-input diagnostics and line-number export for a Review queue.
import { h } from "./dom.js";
import { downloadText } from "./download.js";
import { stat } from "./icons.js";
import { reviewCopiesCsv } from "./review-copy-report.js";

const copyLabelText = (label) => (label === true ? "yes" : label === false ? "no" : String(label));

export function renderReviewCopies(report, shownLines) {
  const shown = new Set(shownLines);
  const { groups, conflicts, exposed, gaps, blindRows } = report;
  const conflicting = groups.filter((group) => group.differing.length).length;
  const repeatedRows = groups.reduce((sum, group) => sum + group.lines.length, 0);
  const diagnostics = [
    ...conflicts
      .filter(({ line, other }) => shown.has(line) || shown.has(other))
      .map(
        ({ line, other, question, label, otherLabel }) =>
          `Line ${line} has ${question} = ${copyLabelText(label)}, but line ${other} has the same input with ${question} = ${copyLabelText(otherLabel)}.`,
      ),
    ...exposed
      .filter(({ line }) => shown.has(line))
      .map(
        ({ line, revealed }) =>
          `Line ${line} is a blind audit row, but line${revealed.length === 1 ? "" : "s"} ${revealed.join(", ")} show${revealed.length === 1 ? "s" : ""} the gate's answers for the identical input. Label line ${line} first, without looking there.`,
      ),
    ...new Set(
      gaps
        .filter(({ line }) => shown.has(line))
        .map(({ other, question }) => `Line ${other} has the same input with no label for ${question} yet.`),
    ),
  ];

  return h(
    "div",
    { class: "grid", style: { gap: "8px" } },
    h(
      "div",
      { class: "stat-row" },
      stat("Inputs queued more than once", `${groups.length} · ${repeatedRows} rows`),
      stat("Repeated inputs with differing human labels", `${conflicting} of ${groups.length}`),
      stat("Blind audit rows with a revealed copy", `${exposed.length} of ${blindRows}`),
    ),
    groups.length
      ? h(
          "ul",
          {},
          groups.map(({ lines, kinds }) => h("li", {}, `Lines ${lines.join(", ")} · ${kinds}`)),
        )
      : h("p", { class: "faint" }, "No inputs are repeated in this queue."),
    diagnostics.length
      ? h(
          "ul",
          {},
          diagnostics.map((message) => h("li", {}, message)),
        )
      : null,
    h(
      "div",
      {},
      h(
        "button",
        {
          class: "btn sm",
          onclick: () => downloadText("jev-review-copies.csv", reviewCopiesCsv(groups), "text/csv"),
        },
        "Download repeated inputs CSV",
      ),
      h("p", { class: "faint" }, "The CSV lists line numbers, counts and question IDs."),
    ),
  );
}
