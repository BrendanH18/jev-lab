import assert from "node:assert/strict";
import { test } from "node:test";
import { workbenchSource } from "./workbench-source.mjs";

test("Bulk Run reports a current Build duplicate-key error before requesting any work", async () => {
  const body = workbenchSource.match(/async function runBulk\(\) \{[\s\S]*?\n\}/)[0];
  const W = { bulk: { source: "current" } },
    messages = [];
  const run = new Function("W", "questionEditorError", "toast", "$", "updateBulkRetry", `${body}; return runBulk;`)(
    W,
    () => "Question id q is repeated",
    (message) => messages.push(message),
    () => null,
    () => {},
  );
  await run();
  assert.deepEqual(messages, ["Question id q is repeated"]);
  assert.equal(W.bulk.running, false);
});

const bulkRowHelpers = new Function(
  `${["rowsPayload", "rowLineFor", "rowsText", "countRows", "jsonMembers", "patchRowLabels", "rowsWithBulkLabels"]
    .map((name) => workbenchSource.match(new RegExp(`function ${name}\\([^]*?\\n\\}`))[0])
    .join("\n")}; return { rowsText, countRows, rowsPayload, rowsWithBulkLabels };`,
)();

test("a leading BOM keeps a pasted JSON array structured for counting and submission", () => {
  const rows = [{ text: "Refund", _expect: { urgent: false }, _test: true }, { text: "Ship\ufefftoday" }];
  const pasted = `\ufeff ${JSON.stringify(rows)}`;
  assert.equal(bulkRowHelpers.countRows(pasted), 2);
  assert.deepEqual(bulkRowHelpers.rowsPayload(pasted), rows);
});

test("keeping a label changes only its line and retains data past the paid run cap", () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({ text: `Ticket ${i}`, source: i }));
  const lines = rows.map((row) => JSON.stringify(row));
  lines.splice(2, 0, "");
  const results = rows.slice(0, 200).map((row, index) => ({ row, index }));
  const text = bulkRowHelpers.rowsWithBulkLabels(lines.join("\n"), results, { 3: { urgent: false } });
  const expected = [...lines];
  expected[4] = JSON.stringify({ ...rows[3], _expect: { urgent: false } });
  assert.equal(text, expected.join("\n"));
});

test("array label edits keep nonempty row indices, typed scalar states and unchanged literal precision", () => {
  const original = '[null, "", false, ["comma,bracket]"], {"_test":true,"number":99999999999999999}]';
  const results = [
    { index: 0, row: false },
    { index: 1, row: ["comma,bracket]"] },
  ];
  assert.equal(bulkRowHelpers.countRows(original), 3);
  assert.equal(bulkRowHelpers.rowsWithBulkLabels(original, results, {}), original);
  assert.equal(
    bulkRowHelpers.rowsWithBulkLabels(original, results, { 0: { urgent: false } }),
    '[null, "", {"text":false,"_expect":{"urgent":false}}, ["comma,bracket]"], {"_test":true,"number":99999999999999999}]',
  );
  assert.throws(() => bulkRowHelpers.rowsWithBulkLabels(original, results, { 1: { urgent: true } }), /array row/);
});

test("the rows editor round-trips numeric and boolean dataset inputs without changing them into text", () => {
  const rows = [false, 0, "0", true];
  assert.deepEqual(JSON.parse(bulkRowHelpers.rowsText(rows)), rows);
});

test("label edits preserve exact numeric literals within the edited row in either editor format", () => {
  const fragment = '{"id":99999999999999999,"data":[{"_expect":"ignore,]}","number":1.2300e-22}]';
  const original = `${fragment},"_expe\\u0063t":{"old":true}}`;
  const result = { index: 0, row: JSON.parse(`${fragment}}`), expect: { old: true } };
  for (const array of [false, true]) {
    const wrap = (s) => (array ? `[\n  ${s}\n]` : s);
    assert.equal(
      bulkRowHelpers.rowsWithBulkLabels(wrap(original), [result], { 0: { urgent: false } }),
      wrap(`${fragment},"_expect":{"urgent":false}}`),
    );
    assert.equal(bulkRowHelpers.rowsWithBulkLabels(wrap(original), [result], {}), wrap(`${fragment}}`));
  }
});

test("Download CSV gives every question a label column, so Import CSV never reads answers as labels", () => {
  // Without a label:<id> column, Import CSV takes a column named after a question as that question's labels.
  const body = workbenchSource.match(/function downloadBulkCsv\(\) \{[\s\S]*?\n\}/)[0];
  const files = [];
  const W = {
    bulk: {
      labels: { 0: { department: "billing" } },
      result: {
        results: [
          { index: 0, row: "Charged twice", answers: { department: {}, refund: {} } },
          { index: 1, row: "Lost parcel", answers: { department: {}, refund: {} } },
        ],
      },
    },
  };
  const download = new Function(
    "W",
    "bulkQuestionsForResult",
    "cellValue",
    "bulkVisibleAnswers",
    "labelText",
    "downloadText",
    `${body} return downloadBulkCsv;`,
  )(
    W,
    () => ({ department: {}, refund: {} }),
    (_answers, q) => ({ text: q === "department" ? "billing" : "87%" }),
    (r) => r.answers,
    (value) => (value === undefined ? "" : String(value)),
    (...args) => files.push(args),
  );
  download();
  const [header, first, second] = files[0][1].split("\n");
  assert.equal(header, '"row","department","refund","label:department","label:refund"');
  assert.equal(first, '"Charged twice","billing","87%","billing",""');
  assert.equal(second, '"Lost parcel","billing","87%","",""');
});
