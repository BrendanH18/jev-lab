import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Keep requests and inputs safe while iterating": Check Bulk inputs, Repair dataset labels and
// Preview duplicate cleanup, followed as a user would on synthetic Harbor Coffee Co. rows. Every count below is worked
// out by hand from the rows beside it.
const QUESTIONS = {
  department: {
    type: "choice",
    instructions: "Which Harbor Coffee Co. team should answer `text`?",
    criteria: {
      billing: "Charges, refunds, invoices and gift cards",
      shipping: "Delivery, tracking and addresses",
      returns: "Damaged, faulty or unwanted items",
    },
  },
  wants_refund: { type: "noul", instructions: "Does `text` ask for money back?" },
  urgency: {
    type: "score",
    instructions: "How soon does `text` need an answer?",
    criteria: ["It can wait a week", "Within two days", "Today"],
  },
};
const REFUND = "Refund the duplicate charge on order 2001";
const PARCEL = "Where is my parcel? Tracking stopped on Monday";
const KETTLE = "My kettle arrived with a cracked lid";
const OFFICE = "Can you ship my order to my office instead?";
const BAG = "The bag in this photo arrived torn";
const GRINDER = "The grinder I received does not turn on";
const lines = (rows) => rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n");

const calls = [];
let app;

test.beforeEach(async () => {
  calls.length = 0;
  // Each test has its own server and data folder, so a repeated run never meets an earlier run's saved dataset.
  app = await startBrowserApp(({ state, questions }) => {
    calls.push(state);
    const answers = {};
    for (const [id, q] of Object.entries(questions)) {
      if (q.type === "choice") {
        const choice = Object.keys(q.criteria)[0];
        answers[id] = { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 };
      } else if (q.type === "score") {
        const legend = Object.fromEntries(q.criteria.entries());
        answers[id] = { type: "score", score: 0, probabilities: { 0: 1 }, legend, confidence: 1 };
      } else answers[id] = { type: "noul", noul: 0.9 };
    }
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 4 } }];
  });
});

test.afterEach(async () => {
  await app?.close();
});

// Put the questions in Build, open Bulk and fill the rows box. `confirms.asked` collects every confirm's message; each
// is answered with the current `confirms.accept`.
async function openBulk(page, questions, rows) {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const confirms = { asked: [], accept: true };
  page.on("dialog", async (dialog) => {
    confirms.asked.push(dialog.message());
    await (confirms.accept ? dialog.accept() : dialog.dismiss());
  });
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(questions));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const rowsBox = page.locator("#bulk-rows").getByRole("textbox");
  await rowsBox.fill(lines(rows));
  const rowsInBox = async () => (await rowsBox.inputValue()).split("\n").map((line) => JSON.parse(line));
  return { confirms, pageErrors, rowsBox, rowsInBox };
}

test("Check Bulk inputs lists missing paths and pictures by row, and Run warns before it spends", async ({ page }) => {
  // The refund question also points at the order number.
  const questions = {
    department: QUESTIONS.department,
    wants_refund: { type: "noul", instructions: "Does `text` ask for money back on order `order.id`?" },
  };
  const NO_FILE = "0123456789abcdef.png"; // named like a picture saved with Add pictures, but never saved
  // Row 2 is a text line, sent as {"text": line}: it has `text` but no `order.id`. Row 3 keeps its words under
  // `message`, so both questions miss `text`. Row 4 names a picture that is not there. Row 5 is held out and complete.
  const rows = [
    { text: REFUND, order: { id: "HC-2001" }, _expect: { department: "billing", wants_refund: true } },
    PARCEL,
    { message: KETTLE, order: { id: "HC-2003" }, _expect: { department: "returns", wants_refund: false } },
    { text: BAG, order: { id: "HC-2004" }, _image: NO_FILE },
    {
      text: GRINDER,
      order: { id: "HC-2005" },
      _image: "grinder-ok",
      _test: true,
      _expect: { department: "returns", wants_refund: true },
    },
  ];
  const missing = (where, path) =>
    `${where}: \`${path}\` is not in the state, so the model cannot see what this question points at. Add the field, or fix the path.`;
  const pathFindings = [
    missing("Row 2 · wants_refund", "order.id"),
    missing("Row 3 · department", "text"),
    missing("Row 3 · wants_refund", "text"),
  ];
  const { confirms, pageErrors, rowsBox } = await openBulk(page, questions, rows);

  // Check Bulk inputs: every finding names a row number and a path, and no label value or marker.
  const report = page.getByRole("status").filter({ hasText: "inputs checked" });
  await page.getByRole("button", { name: "Check Bulk inputs" }).click();
  await expect(report.getByText("5 inputs checked · 4 findings")).toBeVisible();
  await expect(report.getByRole("listitem")).toHaveText([
    ...pathFindings,
    "Row 4: The named picture could not be loaded.",
  ]);
  expect(await report.textContent()).not.toMatch(/billing|returns|true|false|_expect|_test/);
  expect(calls).toEqual([]);

  // Run makes the same check before spending and warns. A missing picture cannot be run past: continuing stops
  // before any call.
  const warning = (n) =>
    `Bulk input checks found ${n} issues. Review Check Bulk inputs before spending, or continue anyway?`;
  const run = page.locator("#bulk-run");
  const table = page.locator("#bulk-table");
  await run.click();
  await expect(
    page.getByRole("alert").filter({ hasText: `Missing image data/workbench/images/${NO_FILE}` }),
  ).toBeVisible();
  expect(confirms.asked).toEqual([warning(4)]);
  expect(calls).toEqual([]);
  await expect(table).toHaveCount(0);

  // Changed inputs need a new check: the report goes away when row 4 gets a picture that exists.
  await rowsBox.fill(lines(rows).replace(NO_FILE, "torn-bag"));
  await expect(report).toHaveCount(0);

  // Run checks the current rows and warns about the three missing paths left. Cancel: nothing is asked, and the
  // findings are on screen.
  await expect(run).toHaveText("Run 5 rows");
  confirms.accept = false;
  await run.click();
  await expect(report.getByText("5 inputs checked · 3 findings")).toBeVisible();
  await expect(report.getByRole("listitem")).toHaveText(pathFindings);
  expect(confirms.asked).toEqual([warning(4), warning(3)]);
  expect(calls).toEqual([]);
  await expect(table).toHaveCount(0);

  // Continue anyway: missing paths are advice, and the run sends the states the check read, one call per row.
  confirms.accept = true;
  await run.click();
  await expect(table.getByRole("heading", { name: "5 of 5 rows" })).toBeVisible();
  expect(confirms.asked).toEqual([warning(4), warning(3), warning(3)]);
  const photo = expect.stringMatching(/^photo_[0-9a-f]{16}$/);
  expect(calls).toHaveLength(5);
  expect(calls).toEqual(
    expect.arrayContaining([
      { text: REFUND, order: { id: "HC-2001" } },
      { text: PARCEL },
      { message: KETTLE, order: { id: "HC-2003" } },
      { text: BAG, order: { id: "HC-2004" }, photo },
      { text: GRINDER, order: { id: "HC-2005" }, photo },
    ]),
  );
  expect(pageErrors).toEqual([]);
});

test("label repairs and duplicate cleanup edit the rows box only, and skip groups with a held-out copy", async ({
  page,
}) => {
  test.setTimeout(120_000);
  // Rows 1 and 3 are one input (the fields in another order) whose three labels disagree. Row 2's three labels fit
  // no answer. Row 7 is a copy of row 4 with the same labels. Row 6 copies held-out row 5, label included, and that
  // label fits no answer. Rows 8 and 9 differ only in their picture.
  const rows = [
    { text: REFUND, channel: "email", _expect: { department: "billing", wants_refund: true, urgency: 2 } },
    { text: OFFICE, channel: "chat", _expect: { department: "postage", wants_refund: "maybe", urgency: 7 } },
    { channel: "email", text: REFUND, _expect: { department: "returns", wants_refund: false, urgency: 0 } },
    { text: PARCEL, channel: "chat", _expect: { department: "shipping", wants_refund: false } },
    { text: KETTLE, channel: "email", _test: true, _expect: { department: "warranty" } },
    { text: KETTLE, channel: "email", _expect: { department: "warranty" } },
    { channel: "chat", text: PARCEL, _expect: { wants_refund: false, department: "shipping" } },
    { text: BAG, _image: "torn-bag", _expect: { department: "returns" } },
    { text: BAG, _image: "intact-bag", _expect: { department: "returns" } },
  ];
  // The repairs chosen below: all three labels on row 2, and two of row 3's three, so rows 1 and 3 still disagree
  // about urgency.
  const repaired = structuredClone(rows);
  repaired[1]._expect = { department: "shipping", wants_refund: false, urgency: 1 };
  repaired[2]._expect = { department: "billing", wants_refund: true, urgency: 0 };
  const cleaned = repaired.filter((_, index) => index !== 6);
  const PROTECTED = "2 rows protected because their input group contains held-out rows.";

  const { confirms, pageErrors, rowsInBox } = await openBulk(page, QUESTIONS, rows);
  const file = async () =>
    JSON.parse(await readFile(`${app.workbenchDir}/datasets/harbor-label-repairs.json`, "utf8")).rows;
  const save = page.getByRole("button", { name: "Save rows and labels" });
  const unsaved = page.getByText("Unsaved rows or labels", { exact: true });
  const table = page.locator("#bulk-table");

  // Save the rows, then run them, so there is a saved dataset and a Bulk result for the edits to leave or clear.
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor label repairs");
  await save.click();
  await expect(page.locator('[data-dataset-id="harbor-label-repairs"]').getByText("loaded")).toBeVisible();
  await expect(unsaved).toBeHidden();
  expect(await file()).toEqual(rows);
  await page.locator("#bulk-run").click();
  await expect(table.getByRole("heading", { name: "9 of 9 rows" })).toBeVisible();
  expect(confirms.asked).toEqual([]); // every row has `text`: no input finding to warn about
  expect(calls).toHaveLength(9);

  // Repair dataset labels: the invalid and conflicting tuning labels, each with its row's input.
  const edits = page.locator("#dataset-edits");
  const picks = edits.getByRole("combobox", { name: /^Repair / });
  const pick = (qid, n) => edits.getByRole("combobox", { name: `Repair ${qid} on row ${n}`, exact: true });
  const previewRepairs = edits.getByRole("button", { name: "Preview label repairs" });
  const apply = edits.getByRole("button", { name: "Apply previewed edits to rows" });
  const preview = edits.getByRole("status");
  await edits.getByRole("button", { name: "Repair dataset labels" }).click();
  await expect(edits.getByText(PROTECTED)).toBeVisible();
  await expect(edits.getByText(/^Row \d+$/)).toHaveText(["Row 1", "Row 2", "Row 3"]);
  await expect(picks).toHaveCount(9);
  for (const text of [
    'department · conflict · current: "billing"',
    "wants_refund · conflict · current: true",
    "urgency · conflict · current: 2",
    'department · invalid · current: "postage"',
    'wants_refund · invalid · current: "maybe"',
    "urgency · invalid · current: 7",
    'department · conflict · current: "returns"',
    "wants_refund · conflict · current: false",
    "urgency · conflict · current: 0",
  ])
    await expect(edits.getByText(text)).toBeVisible();
  await expect(edits.getByText(OFFICE)).toBeVisible();
  await expect(edits.getByText(REFUND)).toHaveCount(2);
  // Rows 5 and 6 are skipped as a group: neither the input nor its label is shown.
  await expect(edits).not.toContainText("warranty");
  await expect(edits).not.toContainText(KETTLE);
  await expect(previewRepairs).toBeDisabled();

  // Choose replacements. Row 1's choice is the label it already has, so it is not a change.
  await pick("department", 1).selectOption("billing");
  await pick("department", 2).selectOption("shipping");
  await pick("wants_refund", 2).selectOption("no");
  await pick("urgency", 2).selectOption({ label: "1 · Within two days" });
  await pick("department", 3).selectOption("billing");
  await pick("wants_refund", 3).selectOption("yes");
  await previewRepairs.click();
  const repairCounts = "5 labels change; 0 duplicate copies removed; 9 rows remain.";
  await expect(preview.getByText(repairCounts)).toBeVisible();
  await expect(
    preview.getByText("Row 2: department; Row 2: wants_refund; Row 2: urgency; Row 3: department; Row 3: wants_refund"),
  ).toBeVisible();
  // A preview changes nothing, and changing a choice withdraws it until the next preview.
  expect(await rowsInBox()).toEqual(rows);
  await pick("department", 1).selectOption({ label: "Keep current label" });
  await expect(preview).toHaveCount(0);
  await expect(apply).toHaveCount(0);
  await previewRepairs.click();
  await expect(preview.getByText(repairCounts)).toBeVisible();

  // Apply previewed edits to rows: the rows box changes and the old Bulk result goes; the saved dataset does not.
  await expect(table).toBeVisible();
  await apply.click();
  await expect(
    page.getByText("Updated the rows editor: 5 labels repaired, 0 copies removed. Save dataset to keep changes."),
  ).toBeVisible();
  expect(await rowsInBox()).toEqual(repaired);
  await expect(table).toHaveCount(0);
  await expect(picks).toHaveCount(0);
  await expect(unsaved).toBeVisible();
  expect(await file()).toEqual(rows);
  // Save rows and labels is the separate step that keeps the repairs.
  await save.click();
  await expect.poll(file).toEqual(repaired);
  expect(confirms.asked).toHaveLength(1); // replacing the saved dataset asks first
  await expect(unsaved).toBeHidden();

  // Preview duplicate cleanup: row 7 goes, as a copy of row 4 with the same labels. Rows 1 and 3 still disagree
  // about urgency, rows 5 and 6 include a held-out row, and rows 8 and 9 name different pictures: all stay.
  const cleanup = edits.getByRole("button", { name: "Preview duplicate cleanup" });
  await cleanup.click();
  await expect(edits.getByText(PROTECTED)).toBeVisible();
  await expect(preview.getByText("0 labels change; 1 duplicate copies removed; 8 rows remain.")).toBeVisible();
  await expect(preview.getByText("Remove rows 7", { exact: true })).toBeVisible();
  await expect(edits).not.toContainText("warranty");
  await expect(edits).not.toContainText(KETTLE);
  expect(await rowsInBox()).toEqual(repaired);
  await apply.click();
  await expect(
    page.getByText("Updated the rows editor: 0 labels repaired, 1 copies removed. Save dataset to keep changes."),
  ).toBeVisible();
  expect(await rowsInBox()).toEqual(cleaned);
  await expect(unsaved).toBeVisible();
  expect(await file()).toEqual(repaired);
  // Nothing is left to remove.
  await cleanup.click();
  await expect(preview.getByText("0 labels change; 0 duplicate copies removed; 8 rows remain.")).toBeVisible();
  await expect(apply).toBeDisabled();

  // Neither tool called the model: the nine calls are the Bulk run's.
  expect(calls).toHaveLength(9);
  expect(pageErrors).toEqual([]);
});

test("a preview made before the rows changed cannot be applied", async ({ page }) => {
  const label = { department: "shipping", wants_refund: false, urgency: 1 };
  // Row 2 is a copy of row 1 with the same labels.
  const rows = [
    { text: PARCEL, _expect: label },
    { text: PARCEL, _expect: label },
    { text: REFUND, _expect: { department: "billing", wants_refund: true, urgency: 2 } },
  ];
  const withFourth = [...rows, { text: OFFICE }];
  const withFifth = [...withFourth, { text: GRINDER }];
  const { pageErrors, rowsBox, rowsInBox } = await openBulk(page, QUESTIONS, rows);
  const edits = page.locator("#dataset-edits");
  const cleanup = edits.getByRole("button", { name: "Preview duplicate cleanup" });
  const apply = edits.getByRole("button", { name: "Apply previewed edits to rows" });
  const preview = edits.getByRole("status");

  await cleanup.click();
  await expect(preview.getByText("0 labels change; 1 duplicate copies removed; 2 rows remain.")).toBeVisible();
  await expect(preview.getByText("Remove rows 2", { exact: true })).toBeVisible();
  await expect(apply).toBeEnabled();

  // Edit the rows: the preview and its Apply button go, and the rows box keeps the edit.
  await rowsBox.fill(lines(withFourth));
  await expect(preview).toHaveCount(0);
  await expect(apply).toHaveCount(0);
  expect(await rowsInBox()).toEqual(withFourth);

  // Preview again, then edit the rows while Apply is still on its way: the edit wins and nothing is applied.
  await cleanup.click();
  await expect(preview.getByText("0 labels change; 1 duplicate copies removed; 3 rows remain.")).toBeVisible();
  const applyPath = "**/api/workbench/dataset-edits/apply";
  let sent;
  await page.route(
    applyPath,
    async (route) => {
      sent = route.request().postDataJSON();
      await rowsBox.fill(lines(withFifth));
      await route.continue();
    },
    { times: 1 },
  );
  await apply.click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "Rows, questions, or labeling drafts changed; edits were not applied. Prepare again." }),
  ).toBeVisible();
  expect(await rowsInBox()).toEqual(withFifth);
  await expect(preview).toHaveCount(0);
  await expect(apply).toHaveCount(0);

  // The server refuses that preview for the changed rows too.
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const stale = await page.request.post(`${app.base}/api/workbench/dataset-edits/apply`, {
    data: { ...sent, rows: lines(withFifth) },
    headers: { "X-Jev-Token": token },
  });
  expect(stale.status()).toBe(400);
  expect(JSON.stringify(await stale.json())).toContain(
    "Rows or questions changed. Prepare and preview dataset edits again.",
  );
  expect(calls).toEqual([]);
  expect(pageErrors).toEqual([]);
});
