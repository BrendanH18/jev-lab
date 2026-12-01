// Compare Review copies using the input and human labeling state. Never read gate answers or shortlists.
import { csvText } from "./csv-export.js";

const present = (value) => value !== null && value !== undefined;

function reviewInputIdentity(row) {
  // Mirror decisions._key: text and {text}, ignored top-level marks, sorted nested keys, retained picture names.
  let input = row;
  if (typeof row === "string") input = { text: row };
  else if (row && typeof row === "object" && !Array.isArray(row))
    input = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "_test" && key !== "_expect"));
  return JSON.stringify(input, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
}

export function reviewCopyReport(items, gates, edits = {}) {
  const groupsByInput = new Map();
  const gated = Object.keys(gates);
  const byLine = new Map();
  for (const { line, kind, row, labels } of items) {
    const identity = reviewInputIdentity(row);
    const blind = kind === "audit" && gated.some((qid) => !present(labels[qid]));
    const labeled = new Set(Object.keys(labels).filter((qid) => present(labels[qid])));
    const human = [...labeled].filter((qid) => kind === "audit" || Object.hasOwn(edits[line] || {}, qid));
    const item = {
      line,
      kind,
      blind,
      labeled,
      human,
      labels: blind ? null : labels,
      position: byLine.size,
    };
    byLine.set(line, item);
    if (!groupsByInput.has(identity)) groupsByInput.set(identity, []);
    groupsByInput.get(identity).push(item);
  }

  const groups = [];
  const conflicts = [];
  const gaps = [];
  const exposed = [];
  const copies = new Map();
  for (const group of groupsByInput.values()) {
    if (group.length < 2) continue;
    const differing = new Set();
    for (const item of group) {
      const others = group.filter((other) => other !== item);
      copies.set(
        item.line,
        others.map((other) => other.line),
      );
      if (item.blind) {
        const revealed = others.filter((other) => !other.blind).map((other) => other.line);
        if (revealed.length) exposed.push({ line: item.line, revealed });
      }
      for (const qid of item.human) {
        for (const other of others) {
          if (!other.labeled.has(qid)) gaps.push({ line: item.line, other: other.line, question: qid });
          // Revealed copies only: reporting a difference would give away a blind row's human label.
          if (
            !item.blind &&
            !other.blind &&
            other.position > item.position &&
            other.human.includes(qid) &&
            item.labels[qid] !== other.labels[qid]
          ) {
            differing.add(qid);
            conflicts.push({
              line: item.line,
              other: other.line,
              question: qid,
              label: item.labels[qid],
              otherLabel: other.labels[qid],
            });
          }
        }
      }
    }
    const kinds = new Set(group.map((item) => item.kind));
    groups.push({
      lines: group.map((item) => item.line),
      kinds: kinds.size > 1 ? "review and audit" : group[0].kind,
      blindRows: group.filter((item) => item.blind).length,
      differing: [...differing],
    });
  }

  return {
    groups,
    conflicts,
    gaps,
    exposed,
    copies,
    order: [...byLine.keys()],
    blindRows: [...byLine.values()].filter((item) => item.blind).length,
  };
}

export function reviewCopyTargets(report, shownLines, currentLine) {
  const conflictLines = new Set(report.conflicts.flatMap(({ line, other }) => [line, other]));
  const exposedLines = new Set(report.exposed.map(({ line }) => line));
  const currentCopies = new Set(report.copies.get(currentLine));
  const copies = shownLines.filter((line) => currentCopies.has(line));
  const position = report.order.indexOf(currentLine);
  return {
    conflict: shownLines.find((line) => conflictLines.has(line)),
    next: copies.find((line) => report.order.indexOf(line) > position) ?? copies[0],
    exposed: shownLines.find((line) => exposedLines.has(line)),
  };
}

export function reviewCopiesCsv(groups) {
  return csvText([
    ["group", "rows", "lines", "kinds", "blind_audit_rows", "differing_questions"],
    ...groups.map(({ lines, kinds, blindRows, differing }, index) => [
      index + 1,
      lines.length,
      lines.join(" "),
      kinds,
      blindRows,
      differing.join(" "),
    ]),
  ]);
}
