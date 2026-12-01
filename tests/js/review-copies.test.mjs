import assert from "node:assert/strict";
import { test } from "node:test";

import { reviewCopiesCsv, reviewCopyReport, reviewCopyTargets } from "../../static/js/review-copy-report.js";

const gates = { topic: 0.62, urgent: 0.71 };
const input = (line, kind, row, topic, urgent) => ({
  line,
  kind,
  row,
  labels: { topic, urgent },
  get answers() {
    throw new Error("Copy diagnostics cannot read gate answers.");
  },
  get candidates() {
    throw new Error("Copy diagnostics cannot read gate shortlists.");
  },
});
const items = () => [
  input(2, "review", { text: "A cracked hopper" }, "shipping", null),
  input(4, "review", { text: "Charged twice", channel: "chat" }, "billing", true),
  input(9, "audit", { text: "Love the Sumatra roast", channel: "email" }, null, null),
  input(13, "audit", { text: "A question about decaf" }, "beans", false),
  input(15, "audit", { text: "Parcel left at the wrong door" }, "shipping", null),
  input(20, "review", { channel: "email", text: "Love the Sumatra roast", _test: true }, "beans", false),
  input(22, "audit", { channel: "chat", text: "Charged twice" }, "wholesale", true),
  input(24, "audit", { text: "Parcel left at the wrong door" }, null, null),
];
const edited = {
  4: { topic: "billing", urgent: true },
  20: { urgent: false },
};

test("Review counts copies, flags differing human labels and never exports input or label values", () => {
  const report = reviewCopyReport(items(), gates, edited);
  assert.equal(report.groups.length, 3);
  assert.equal(
    report.groups.reduce((total, group) => total + group.lines.length, 0),
    6,
  );
  assert.equal(report.groups.filter((group) => group.differing.length).length, 1);
  assert.equal(report.blindRows, 3);
  assert.equal(report.copies.has(2), false);
  assert.deepEqual(report.copies.get(4), [22]);
  assert.deepEqual(report.conflicts, [
    { line: 4, other: 22, question: "topic", label: "billing", otherLabel: "wholesale" },
  ]);
  assert.deepEqual(report.exposed, [{ line: 9, revealed: [20] }]);
  assert.deepEqual(report.gaps, [
    { line: 20, other: 9, question: "urgent" },
    { line: 15, other: 24, question: "topic" },
  ]);
  assert.equal(
    reviewCopiesCsv(report.groups),
    '"group","rows","lines","kinds","blind_audit_rows","differing_questions"\r\n' +
      '"1","2","4 22","review and audit","0","topic"\r\n' +
      '"2","2","9 20","review and audit","1",""\r\n' +
      '"3","2","15 24","audit","2",""\r\n',
  );
});

test("Review copy commands respect visible lines and wrap in queue order", () => {
  const report = reviewCopyReport(items(), gates, edited);
  const allLines = items().map(({ line }) => line);
  assert.deepEqual(reviewCopyTargets(report, allLines, 4), { conflict: 4, next: 22, exposed: 9 });
  assert.deepEqual(reviewCopyTargets(report, allLines, 22), { conflict: 4, next: 4, exposed: 9 });
  assert.deepEqual(reviewCopyTargets(report, [22, 20], 4), { conflict: 22, next: 22, exposed: undefined });
  assert.deepEqual(reviewCopyTargets(report, allLines, 2), { conflict: 4, next: undefined, exposed: 9 });
  const noCopies = reviewCopyReport(items().slice(0, 5), gates, edited);
  assert.equal(noCopies.groups.length, 0);
  assert.equal(noCopies.blindRows, 2);
  assert.deepEqual(reviewCopyTargets(noCopies, allLines, 4), {
    conflict: undefined,
    next: undefined,
    exposed: undefined,
  });
});

test("Review leaves partially labeled blind copies out of human-label comparisons", () => {
  const rows = items();
  rows.find(({ line }) => line === 9).labels.urgent = true;
  const report = reviewCopyReport(rows, gates, edited);
  assert.ok(report.exposed.some(({ line }) => line === 9));
  assert.deepEqual(report.groups.find(({ lines }) => lines.includes(9)).differing, []);
  assert.doesNotMatch(reviewCopiesCsv(report.groups), /true|false|beans/);
});

test("Review ignores row marks and field order while retaining the picture name", () => {
  const rows = [
    input(1, "review", { _image: "one.png", data: { x: 1, y: 2 } }, null, null),
    input(2, "review", { data: { y: 2, x: 1 }, _image: "one.png", _expect: { topic: "billing" } }, null, null),
    input(3, "review", { _image: "two.png", data: { y: 2, x: 1 } }, null, null),
    input(4, "review", "One line", null, null),
    input(5, "review", { text: "One line", _test: true }, null, null),
  ];
  assert.deepEqual(
    reviewCopyReport(rows, gates).groups.map(({ lines }) => lines),
    [
      [1, 2],
      [4, 5],
    ],
  );
});

test("Review preserves scalar and array input types when grouping copies", () => {
  const rows = [1, 2, true, {}, [1], { 0: 1 }, 1, [1]].map((row, index) => input(index + 1, "review", row, null, null));
  assert.deepEqual(
    reviewCopyReport(rows, gates).groups.map(({ lines }) => lines),
    [
      [1, 7],
      [5, 8],
    ],
  );
});
