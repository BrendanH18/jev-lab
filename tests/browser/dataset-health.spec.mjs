import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Check dataset health", "Label missing tuning rows before Bulk", "Write labeling guidelines" and
// "Measure label agreement", followed as a user would on synthetic Harbor Coffee Co. rows. Expected coverage counts,
// agreement, Cohen's kappa and intervals are computed here from the guide's definitions, independently of jev/.
const OPTIONS = ["billing", "shipping", "returns"];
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
};
const QIDS = Object.keys(QUESTIONS);
const REFUND = "Refund the duplicate charge on order 2001";
const PARCEL = "Where is my parcel? Tracking stopped on Monday";
const KETTLE = "My kettle arrived with a cracked lid";
// Row 3 repeats row 1 in another field order with a conflicting label, row 5 has no channel, row 6's label fits no
// option, and row 8 repeats held-out row 7 on the tuning side.
const ROWS = [
  { text: REFUND, channel: "email", _expect: { department: "billing", wants_refund: true } },
  { text: PARCEL, channel: "chat", _expect: { department: "shipping", wants_refund: false } },
  { channel: "email", text: REFUND, _expect: { department: "returns", wants_refund: true } },
  { text: "The grinder I received does not turn on", channel: "chat", _expect: { department: "returns" } },
  { text: "Please send a copy of my March invoice" },
  {
    text: "Can you ship my order to my office instead?",
    channel: "chat",
    _expect: { department: "postage", wants_refund: false },
  },
  { text: KETTLE, channel: "email", _test: true, _expect: { department: "returns" } },
  { text: KETTLE, channel: "email" },
];
// The rows after labeling the missing tuning labels: row 4 in the page, row 8 from the CSV, row 5 in the page.
const LABELED = ROWS.map((row) => structuredClone(row));
LABELED[3]._expect.wants_refund = false;
LABELED[4]._expect = { department: "billing", wants_refund: false };
LABELED[7]._expect = { department: "returns", wants_refund: true };
// Label agreement runs on tuning rows only, so row 7's held-out marker is dropped before the sample is drawn.
const TUNING = LABELED.map(({ _test, ...row }) => row);

const valid = { department: (v) => OPTIONS.includes(v), wants_refund: (v) => typeof v === "boolean" };
const inputOf = ({ _expect, _test, ...input }) => input;
// The guide's input identity: labels, test markers and JSON field order are ignored.
const identity = (row) => JSON.stringify(Object.entries(inputOf(row)).sort());
const distinct = (rows) => new Set(rows.map(identity)).size;
const status = (row, qid) => {
  const value = row._expect?.[qid];
  return value === undefined || value === null ? "missing" : valid[qid](value) ? "labeled" : "invalid";
};
const count = (rows, qid, kind) => rows.filter((row) => status(row, qid) === kind).length;

const NOTES = {
  department: "Billing is about money; returns is about damaged or unwanted items.",
  wants_refund: "Yes only when the customer asks for money back, not for a replacement.",
};
const GUIDELINES = {
  department: {
    note: NOTES.department,
    examples: [
      { input: "My mug arrived chipped", label: "returns", why: "Damaged item" },
      { input: PARCEL, label: "shipping" }, // a copy of row 2: hidden on that row while labeling blind
    ],
  },
  wants_refund: {
    note: NOTES.wants_refund,
    examples: [{ input: "Please send a new one, mine arrived broken", label: false, why: "Asks for a replacement" }],
  },
};

// The second person's blind labels, by dataset row number. The saved ones are each row's valid labels.
const SECOND = {
  1: { department: "billing", wants_refund: true },
  2: { department: "shipping", wants_refund: false },
  4: { department: "returns", wants_refund: true },
  5: { department: "shipping", wants_refund: false },
  6: { wants_refund: false },
  7: { department: "returns" },
};
const savedLabels = (n) =>
  Object.fromEntries(Object.entries(TUNING[n - 1]._expect).filter(([qid, value]) => valid[qid](value)));
// [saved, second] label pairs per question, for the labels both gave.
const pairs = Object.fromEntries(
  QIDS.map((qid) => [
    qid,
    Object.entries(SECOND)
      .filter(([, labels]) => qid in labels)
      .map(([n, labels]) => [savedLabels(Number(n))[qid], labels[qid]]),
  ]),
);
// Cohen's kappa: (observed - chance) / (1 - chance), chance from the two label mixes.
function kappa(list) {
  const n = list.length;
  const observed = list.filter(([a, b]) => a === b).length / n;
  const tally = (i) => list.reduce((m, p) => m.set(p[i], (m.get(p[i]) || 0) + 1), new Map());
  const [first, second] = [tally(0), tally(1)];
  const chance = [...first].reduce((sum, [label, c]) => sum + c * (second.get(label) || 0), 0) / (n * n);
  return (observed - chance) / (1 - chance);
}
const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
// The 95% Wilson interval as the page shows it, "30%–90%".
function wilson(k, n) {
  const z = 1.959964;
  const p = k / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const denom = 1 + (z * z) / n;
  return `${pct(k ? (centre - spread) / denom : 0)}–${pct(k === n ? 1 : (centre + spread) / denom)}`;
}
const shown = (v) => (typeof v === "boolean" ? (v ? "yes" : "no") : v);
const cellsOf = (rows) => rows.evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((td) => td.textContent)));

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          department: {
            type: "choice",
            choice: "billing",
            probabilities: { billing: 0.8, shipping: 0.1, returns: 0.1 },
            confidence: 0.8,
          },
          wants_refund: { type: "noul", noul: 0.9 },
        },
        usage: { input_tokens: 100, output_tokens: 2 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("dataset health, pre-run labeling, guidelines and label agreement follow the guide", async ({ page }) => {
  test.setTimeout(120_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("dialog", (dialog) => dialog.accept()); // replacing the saved dataset and Bulk's input checks ask first
  const file = async () => JSON.parse(await readFile(`${app.workbenchDir}/datasets/harbor-label-health.json`, "utf8"));
  const rowsBox = page.locator("#bulk-rows").getByRole("textbox");
  const rowsInBox = async () => (await rowsBox.inputValue()).split("\n").map((line) => JSON.parse(line));

  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  await rowsBox.fill(ROWS.map((row) => JSON.stringify(row)).join("\n"));

  // Check dataset health: duplicates, conflicts, tuning/test overlap and label coverage, by row number only.
  const health = page.locator("#dataset-health");
  await health.getByRole("button", { name: "Check dataset health" }).click();
  await expect(health.getByText(`${ROWS.length} rows · ${distinct(ROWS)} unique inputs.`)).toBeVisible();
  await expect(health.getByRole("listitem")).toContainText([
    "Rows 1, 3",
    "Rows 7, 8",
    "department: rows 1, 3",
    "Tuning rows 8; test rows 7",
  ]);
  const [coverage, sliceTable] = [health.getByRole("table").first(), health.getByRole("table").nth(1)];
  expect(await cellsOf(coverage.locator("tbody tr"))).toEqual(
    QIDS.map((qid) => {
      const missing = ROWS.flatMap((row, i) => (status(row, qid) === "missing" ? [i + 1] : []));
      const invalid = ROWS.flatMap((row, i) => (status(row, qid) === "invalid" ? [i + 1] : []));
      return [
        qid,
        String(count(ROWS, qid, "labeled")),
        `${missing.length}Row numbers${missing.join(", ")}`,
        invalid.length ? `${invalid.length} · rows ${invalid.join(", ")}` : "0",
      ];
    }),
  );
  await expect(sliceTable).toHaveCount(0);

  // Label coverage by slice: rows without a channel form the (none) slice; tuning and held-out rows counted apart.
  await health.getByRole("combobox", { name: "Dataset health slice field" }).selectOption("channel");
  await expect(sliceTable.getByRole("columnheader", { name: "Split", exact: true })).toBeVisible();
  const expectedSlices = ["email", "chat", "(none)"].flatMap((value) => {
    const group = ROWS.filter((row) => (row.channel ?? "(none)") === value);
    return [
      ["Tuning", false],
      ["Held-out", true],
    ].flatMap(([split, held]) => {
      const part = group.filter((row) => !!row._test === held);
      return QIDS.map((qid) =>
        [value, group.length, distinct(group), split, part.length, distinct(part), qid]
          .concat(["labeled", "missing", "invalid"].map((kind) => count(part, qid, kind)))
          .map(String),
      );
    });
  });
  expect(await cellsOf(sliceTable.locator("tbody tr"))).toEqual(expectedSlices);
  // Findings never show a label value, held-out or not.
  expect(await health.textContent()).not.toMatch(/billing|shipping|returns|postage/);

  // Save the rows so the dataset can carry guidelines.
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor label health");
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  const dataset = page.locator('[data-dataset-id="harbor-label-health"]');
  await expect(dataset.getByText("loaded", { exact: true })).toBeVisible();

  // Write labeling guidelines: a note and examples per question, then Save guidelines.
  await dataset.getByRole("button", { name: "Guidelines", exact: true }).click();
  const addExample = dataset.getByRole("button", { name: "Add example" });
  for (const [index, qid] of QIDS.entries()) {
    await dataset.getByRole("textbox", { name: `Labeling note for ${qid}` }).fill(GUIDELINES[qid].note);
    for (const [i, example] of GUIDELINES[qid].examples.entries()) {
      await addExample.nth(index).click();
      await dataset.getByRole("textbox", { name: `Example ${i + 1} input for ${qid}` }).fill(example.input);
      await dataset
        .getByRole("combobox", { name: `Example ${i + 1} label for ${qid}` })
        .selectOption(shown(example.label));
      if (example.why)
        await dataset.getByRole("textbox", { name: `Example ${i + 1} reason for ${qid}` }).fill(example.why);
    }
  }
  await dataset.getByRole("button", { name: "Save guidelines" }).click();
  await expect(dataset.getByRole("button", { name: "Guidelines · 2", exact: true })).toBeVisible();
  expect(await file()).toMatchObject({ rows: ROWS, guidelines: GUIDELINES });

  // Label missing rows: blank controls for missing tuning labels only. Row 6's invalid label is kept and held-out row
  // 7 never enters the queue. The loaded dataset's guideline sits beside each control.
  await page.getByRole("button", { name: "Label missing rows" }).click();
  const labeling = page.locator("#prelabel-panel");
  const missingLabels = ROWS.flatMap((row) => (row._test ? [] : QIDS.filter((qid) => status(row, qid) === "missing")));
  await expect(
    labeling.getByText(`0 of ${missingLabels.length} missing labels filled across 3 tuning rows · showing 3 rows`),
  ).toBeVisible();
  await expect(labeling.locator("#prelabel-queue > div > b")).toHaveText(["Row 4", "Row 5", "Row 8"]);
  const row5 = labeling.locator("#prelabel-row-4");
  await row5.getByText("How to label department").first().click();
  await expect(row5.locator("details.guideline").first()).toContainText(NOTES.department);
  await expect(row5.locator("details.guideline").first()).toContainText(`“${PARCEL}” → shipping`);

  // A slice: chat rows, then email rows. The draft for row 4 survives the filter change.
  await labeling.getByRole("combobox", { name: "Labeling slice field" }).selectOption("channel");
  const sliceValue = labeling.getByRole("combobox", { name: "Labeling slice value" });
  await sliceValue.selectOption("chat");
  await expect(labeling.locator("#prelabel-queue > div > b")).toHaveText(["Row 4"]);
  await labeling.getByRole("combobox", { name: "Label wants_refund for row 4" }).selectOption("no");
  await sliceValue.selectOption("email");
  await expect(labeling.locator("#prelabel-queue > div > b")).toHaveText(["Row 8"]);
  await expect(labeling.getByText(/^1 of 5 missing labels filled/)).toBeVisible();

  // Download tuning labeling CSV: the slice's eligible rows, blank label columns, no labels or guidelines.
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    labeling.getByRole("button", { name: "Download tuning labeling CSV" }).click(),
  ]);
  const csv = await readFile(await download.path(), "utf8");
  const lines = csv.trimEnd().split("\n");
  expect(lines[0]).toBe("row_id,input,missing,label:department,label:wants_refund");
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain(KETTLE);
  expect(lines[1]).toMatch(/,"\[""department"", ""wants_refund""\]",,$/);
  expect(csv).not.toMatch(/billing|shipping|returns|postage|_test|money/);

  // Import tuning labeling CSV rejects a label that fits no answer, then previews the filled cells as drafts.
  const importCsv = async (text) => {
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      labeling.getByRole("button", { name: "Import tuning labeling CSV" }).click(),
    ]);
    await chooser.setFiles({ name: "tuning-labels.csv", mimeType: "text/csv", buffer: Buffer.from(text) });
  };
  await importCsv(csv.replace(/,,\n$/, ",postage,\n"));
  await expect(page.getByRole("alert").filter({ hasText: "'postage' is not an answer to department" })).toBeVisible();
  const rejected = errors.splice(0);
  expect(rejected).toHaveLength(2);
  expect(rejected).toEqual(
    expect.arrayContaining([
      expect.stringContaining("400"),
      expect.stringContaining("'postage' is not an answer to department"),
    ]),
  );
  await importCsv(csv.replace(/,,\n$/, ",returns,yes\n"));
  await expect(labeling.getByText("1 rows matched · 2 labels imported")).toBeVisible();
  await labeling.getByRole("button", { name: "Accept imported label drafts" }).click();
  await expect(labeling.getByText(/^3 of 5 missing labels filled/)).toBeVisible();

  // Back to every row, filter by status, and Next incomplete row goes to row 5.
  await labeling.getByRole("combobox", { name: "Labeling slice field" }).selectOption({ label: "All rows" });
  await labeling.getByRole("combobox", { name: "Pre-run labeling status" }).selectOption("incomplete");
  await expect(labeling.getByRole("status")).toHaveText("2 rows ready · 1 incomplete in this slice · showing 1");
  await labeling.getByRole("button", { name: "Next incomplete row" }).click();
  const department5 = labeling.getByRole("combobox", { name: "Label department for row 5" });
  await expect(department5).toBeFocused();
  await department5.selectOption("billing");
  await labeling.getByRole("combobox", { name: "Label wants_refund for row 5" }).selectOption("no");
  await expect(labeling.getByRole("status")).toHaveText("3 rows ready · 0 incomplete in this slice · showing 0");

  // Apply changes the rows box only and hides the health report; Save rows and labels keeps the labels.
  await labeling.getByRole("button", { name: "Apply 5 labels to rows" }).click();
  await expect.poll(rowsInBox).toEqual(LABELED);
  await expect(health.getByText(/unique inputs/)).toHaveCount(0);
  expect((await file()).rows).toEqual(ROWS);
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  await expect.poll(async () => (await file()).rows).toEqual(LABELED);
  expect((await file()).guidelines).toEqual(GUIDELINES); // the same questions keep the guidelines

  // Agreement samples tuning rows here: make row 7 a tuning row and save again before drawing.
  await rowsBox.fill(TUNING.map((row) => JSON.stringify(row)).join("\n"));
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  await expect.poll(async () => (await file()).rows).toEqual(TUNING);

  // Measure label agreement on a blind sample: every labeled row, the duplicate copies drawn once.
  await dataset.getByRole("button", { name: "Label agreement", exact: true }).click();
  await dataset.getByRole("spinbutton", { name: "Rows to sample from harbor-label-health" }).fill("10");
  await dataset.getByRole("button", { name: "Draw sample", exact: true }).click();
  const drawn = Object.keys(SECOND).length;
  await expect(
    dataset.getByText(`${drawn} of ${drawn} labeled rows, drawn at random.`, { exact: false }),
  ).toBeVisible();
  const secondLabels = dataset.getByRole("combobox", { name: /^Second label for / });
  // Each row asks only the questions its saved (valid) labels cover; the saved labels stay hidden.
  await expect(secondLabels).toHaveCount(Object.values(SECOND).flatMap(Object.keys).length);
  for (const select of await secondLabels.all()) await expect(select).toHaveValue("");
  await expect(dataset.getByRole("combobox", { name: "Second label for department on row 6" })).toHaveCount(0);
  await expect(dataset.getByRole("combobox", { name: "Second label for wants_refund on row 7" })).toHaveCount(0);
  // On a blind row an example that copies the row is hidden.
  const parcelCard = dataset.locator(".queue-item").filter({ has: page.getByText("row 2", { exact: true }) });
  await parcelCard.getByText("How to label department").click();
  const parcelGuide = parcelCard.locator("details.guideline").first();
  await expect(parcelGuide).toContainText("“My mug arrived chipped” → returns · Damaged item");
  await expect(parcelGuide).toContainText("1 example matches this row and is hidden while you label blind.");
  await expect(parcelGuide).not.toContainText(`“${PARCEL}”`);

  for (const [n, labels] of Object.entries(SECOND)) {
    for (const [qid, value] of Object.entries(labels)) {
      await dataset.getByRole("combobox", { name: `Second label for ${qid} on row ${n}` }).selectOption(shown(value));
    }
  }
  await dataset.getByRole("button", { name: `Compare ${drawn} labeled rows`, exact: true }).click();
  const every = Object.values(pairs).flat();
  const agree = every.filter(([a, b]) => a === b).length;
  await expect(
    dataset.getByText(`${agree} of ${every.length} · ${pct(agree / every.length, 1)}`, { exact: true }),
  ).toBeVisible();
  const rowsAgree = Object.entries(SECOND).filter(([n, labels]) =>
    Object.entries(labels).every(([qid, value]) => savedLabels(Number(n))[qid] === value),
  ).length;
  await expect(
    dataset.getByText(`${rowsAgree} of ${drawn} · ${pct(rowsAgree / drawn, 1)} ${wilson(rowsAgree, drawn)}`, {
      exact: true,
    }),
  ).toBeVisible();
  const agreementTable = dataset
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "Cohen's kappa" }) });
  await expect(agreementTable).toBeVisible();
  // By hand: department (0.8 - 0.32) / 0.68 = 0.71, wants_refund (0.8 - 0.56) / 0.44 = 0.55.
  expect(await cellsOf(agreementTable.locator("tbody tr"))).toEqual(
    QIDS.map((qid) => {
      const list = pairs[qid];
      const same = list.filter(([a, b]) => a === b).length;
      const differ = list.filter(([a, b]) => a !== b);
      expect(differ).toHaveLength(1);
      return [
        qid,
        String(list.length),
        `${same} · ${pct(same / list.length, 1)} ${wilson(same, list.length)}`,
        kappa(list).toFixed(2),
        `saved ${shown(differ[0][0])}, second ${shown(differ[0][1])} · 1 row`,
      ];
    }),
  );
  await expect(dataset.getByRole("heading", { name: "Where they differ · 2" })).toBeVisible();

  // Settle: keep the saved label on row 4, take the second on row 5. Only the changed label is written.
  await dataset.getByRole("combobox", { name: "Settle wants_refund on row 4" }).selectOption("no");
  await dataset.getByRole("combobox", { name: "Settle department on row 5" }).selectOption("shipping");
  await dataset.getByRole("button", { name: "Save settled labels on 1 row to “Harbor label health”" }).click();
  await expect(
    page.getByText(/^Changed 1 label on 1 row of data\/workbench\/datasets\/harbor-label-health\.json/),
  ).toBeVisible();
  const settled = structuredClone(TUNING);
  settled[4]._expect.department = "shipping";
  expect((await file()).rows).toEqual(settled);
  await expect.poll(rowsInBox).toEqual(settled);

  // Nothing above called the model. A Bulk run sends each row's input only: no labels, test markers or guidelines.
  expect(calls).toEqual([]);
  // Put row 7's held-out marker back so the run below shows Bulk strips it.
  const withHeldOut = settled.map((row, i) => (ROWS[i]._test ? { ...row, _test: true } : row));
  await rowsBox.fill(withHeldOut.map((row) => JSON.stringify(row)).join("\n"));
  await expect.poll(async () => (await rowsInBox()).filter((row) => row._test)).toHaveLength(1);
  await page.locator("#bulk-run").click();
  const done = `${ROWS.length} of ${ROWS.length} rows`;
  await expect(page.locator("#bulk-table").getByRole("heading", { name: done })).toBeVisible();
  expect(calls).toHaveLength(ROWS.length);
  const byText = (a, b) => identity(a).localeCompare(identity(b));
  expect(calls.map(({ state }) => state).sort(byText)).toEqual(ROWS.map(inputOf).sort(byText));
  const sent = JSON.stringify(calls);
  const guideOnly = [NOTES.department, NOTES.wants_refund, "My mug arrived chipped", "Please send a new one"];
  for (const word of ["_expect", "_test", "guideline", ...guideOnly]) expect(sent).not.toContain(word);
  expect(errors).toEqual([]);
});
