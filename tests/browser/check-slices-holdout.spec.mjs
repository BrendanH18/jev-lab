import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Keep a gate as a check" → "Require targets for a slice", and "Check on unseen rows" with
// "Targets at 95% confidence" and the costs' lowest-cost row. Synthetic Harbor Coffee Co. tickets; the stub states
// each row's answer and confidence. The folds and every expected number are computed here from the guide's
// definitions, independently of jev/checks.py, jev/holdout.py and jev/cost.py.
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
};
const TOPIC = {
  billing: "Refund the duplicate charge on Harbor order",
  shipping: "Track the parcel for Harbor order",
  returns: "Return the chipped mug from Harbor order",
};
const wrongFor = (label) => OPTIONS[(OPTIONS.indexOf(label) + 1) % OPTIONS.length];

// Slice targets: email rows are all right, two of five chat rows are wrong, one phone row, and one held-out fax row.
const SLICE_ROWS = [
  ["email", "billing", true],
  ["chat", "shipping", true],
  ["email", "shipping", true],
  ["chat", "returns", true],
  ["email", "returns", true],
  ["chat", "billing", true],
  ["email", "billing", true],
  ["chat", "shipping", false],
  ["email", "shipping", true],
  ["chat", "returns", false],
  ["phone", "billing", true],
  ["fax", "returns", true, true],
].map(([channel, label, right, held], i) => ({
  input: { text: `${TOPIC[label]} ${2001 + i}`, channel },
  label,
  answer: right ? label : wrongFor(label),
  confidence: right ? 0.92 : 0.8,
  held: Boolean(held),
}));

// Check on unseen rows: [rows, right, confidence]. One wrong row sits at 0.98 among right ones: thresholds tuned
// without it automate it, so 99% falls short on unseen rows. 36 right rows at 0.99 just show 90% at 95% confidence
// on every row (36 / (36 + z²) ≥ 0.9), but a fold tuned on four fifths of them cannot.
const BLOCKS = [
  [36, true, 0.99],
  [1, false, 0.98],
  [4, true, 0.97],
  [3, true, 0.8],
  [2, false, 0.8],
  [1, true, 0.6],
  [3, false, 0.6],
];
const HOLDOUT = BLOCKS.flatMap(([count, right, confidence]) =>
  Array.from({ length: count }, () => [right, confidence]),
).map(([right, confidence], i) => {
  const label = OPTIONS[i % OPTIONS.length];
  return { input: { text: `${TOPIC[label]} ${3001 + i}` }, label, answer: right ? label : wrongFor(label), confidence };
});
const N = HOLDOUT.length;

const byText = new Map([...SLICE_ROWS, ...HOLDOUT].map((r) => [r.input.text, r]));
// The answer's probability is its confidence.
function probabilities(answer, p) {
  const [first, second] = OPTIONS.filter((option) => option !== answer);
  return { [answer]: p, [first]: (1 - p) * 0.6, [second]: (1 - p) * 0.4 };
}

// Formatting as the panels show it.
const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
const money = (v) => `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The 95% Wilson score interval.
const Z = 1.959964;
const EPS = 1e-9;
function wilson(correct, n) {
  const p = correct / n;
  const z2 = Z * Z;
  const centre = p + z2 / (2 * n);
  const spread = Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const denom = 1 + z2 / n;
  return [
    correct === 0 ? 0 : Math.max(0, (centre - spread) / denom),
    correct === n ? 1 : Math.min(1, (centre + spread) / denom),
  ];
}
const interval = (correct, n) =>
  wilson(correct, n)
    .map((v) => pct(v))
    .join("–");

// Folds: identical inputs together, row counts balanced over five parts. Every input here is distinct, so the inputs,
// ordered by the SHA-256 of their JSON (labels left out, keys sorted, as Python writes it), are dealt round the folds.
const FOLDS = 5;
const keyOf = (input) =>
  `{${Object.keys(input)
    .sort()
    .map((k) => `${JSON.stringify(k)}: ${JSON.stringify(input[k])}`)
    .join(", ")}}`;
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const FOLD = [];
HOLDOUT.map((r, i) => [sha(keyOf(r.input)), i])
  .sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))
  .forEach(([, i], k) => {
    FOLD[i] = k % FOLDS;
  });

// A threshold on the 0.01 grid admits a row when its confidence + EPS reaches it.
const LEVEL = HOLDOUT.map((r) => Math.min(100, Math.floor((r.confidence + EPS) * 100)));
const RIGHT = HOLDOUT.map((r) => r.label === r.answer);
const ALL = HOLDOUT.map((_, i) => i);
const admitted = (rows, step) => rows.filter((i) => LEVEL[i] >= step);
const goodOf = (rows) => rows.filter((i) => RIGHT[i]).length;
const meets = (rows, target, bound) => {
  if (!rows.length) return false;
  const value = bound === "lower" ? wilson(goodOf(rows), rows.length)[0] : goodOf(rows) / rows.length;
  return value + EPS >= target;
};
// As Calibrate's shortcuts tune one question: the lowest threshold whose automated rows reach the target.
function tune(rows, target, bound) {
  for (let step = 0; step <= 100; step++) if (meets(admitted(rows, step), target, bound)) return step;
  return null;
}
const trainOf = (f) => ALL.filter((i) => FOLD[i] !== f);
const foldRows = (f) => ALL.filter((i) => FOLD[i] === f);
const threshold = (step) => (step / 100).toFixed(2);
const spreadText = (steps) => {
  const [lo, hi] = [Math.min(...steps), Math.max(...steps)];
  return lo === hi ? threshold(lo) : `${threshold(lo)}–${threshold(hi)}`;
};

// One row of the table per target: tuned on every labeled row, then each fold routed by thresholds tuned on the rest.
function holdoutRow(target, bound) {
  const whole = tune(ALL, target, bound);
  const steps = Array.from({ length: FOLDS }, (_, f) => tune(trainOf(f), target, bound));
  const unseen = steps.flatMap((step, f) => (step === null ? [] : admitted(foldRows(f), step)));
  const tuned = whole === null ? null : admitted(ALL, whole);
  const accuracy = unseen.length ? goodOf(unseen) / unseen.length : null;
  const tunedAccuracy = tuned?.length ? goodOf(tuned) / tuned.length : null;
  const gap = tunedAccuracy !== null && accuracy !== null ? tunedAccuracy - accuracy : null;
  const below = accuracy !== null && accuracy + EPS < target;
  const reached = steps.filter((step) => step !== null);
  const unreached = FOLDS - reached.length;
  const name = bound === "lower" ? `${pct(target)} at 95% confidence` : `${pct(target)} accurate`;
  const cells = [
    name,
    tuned
      ? `≥ ${threshold(whole)}automates ${pct(tuned.length / N)} · ${pct(tunedAccuracy, 1)} accurate`
      : "not reached",
    accuracy === null
      ? "automates none"
      : `${pct(accuracy, 1)} accurate ${interval(goodOf(unseen), unseen.length)}automates ${pct(unseen.length / N)} (${unseen.length} of ${N})${below ? "Below target" : ""}`,
    gap === null ? "—" : `${gap > 0 ? "−" : gap < 0 ? "+" : ""}${Math.abs(gap * 100).toFixed(1)} pts`,
    `${reached.length ? spreadText(reached) : "—"}${unreached ? `${unreached} of ${FOLDS} folds could not reach it` : ""}`,
  ];
  return { name, whole, below, unreached, cells };
}

// The lowest-cost row at the default $2 a review and $20 a mistake: each fold's cheapest threshold (most saved, then
// most automated, then the lower threshold; none when nothing is worth automating) routes the fold it never saw.
const REVIEW = 2;
const ERROR = 20;
function cheapest(rows) {
  let best = null;
  for (let step = 0; step <= 100; step++) {
    const auto = admitted(rows, step);
    const key = [auto.reduce((sum, i) => sum + REVIEW - (RIGHT[i] ? 0 : ERROR), 0), auto.length, -step];
    if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1])) best = { step, key };
  }
  return best.key[1] === 0 || best.key[0] < 0 ? null : best.step;
}
const perThousand = (auto) => ((REVIEW * (N - auto.length) + ERROR * (auto.length - goodOf(auto))) / N) * 1000;
function costRow() {
  const whole = cheapest(ALL);
  const tuned = whole === null ? [] : admitted(ALL, whole);
  const steps = Array.from({ length: FOLDS }, (_, f) => cheapest(trainOf(f)));
  const unseen = steps.flatMap((step, f) => (step === null ? [] : admitted(foldRows(f), step)));
  const [tunedCost, unseenCost] = [perThousand(tuned), perThousand(unseen)];
  const gap = unseenCost - tunedCost;
  const chosen = steps.filter((step) => step !== null);
  const reviewFolds = FOLDS - chosen.length;
  return [
    "lowest cost",
    whole === null
      ? `review every row${money(tunedCost)} per 1,000 rows`
      : `≥ ${threshold(whole)}${money(tunedCost)} per 1,000 rows · automates ${pct(tuned.length / N)}`,
    `${money(unseenCost)} per 1,000 rows${
      unseen.length
        ? `automates ${pct(unseen.length / N)} (${unseen.length} of ${N}) · ${pct(goodOf(unseen) / unseen.length, 1)} accurate`
        : "automates none"
    }${unseenCost > REVIEW * 1000 + EPS ? "Costs more than reviewing every row" : ""}`,
    `${gap > 0 ? "+" : gap < 0 ? "−" : ""}${money(Math.abs(gap))}`,
    `${chosen.length ? spreadText(chosen) : "—"}${reviewFolds ? `${reviewFolds} of ${FOLDS} folds chose to review every row` : ""}`,
  ];
}

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request.state);
    const { answer, confidence } = byText.get(request.state.text);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          department: { type: "choice", choice: answer, probabilities: probabilities(answer, confidence), confidence },
        },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

// Each test reads only the calls it makes.
test.beforeEach(() => {
  calls.length = 0;
});

async function openBulk(page) {
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  return page.locator("#bulk-rows").getByRole("textbox");
}

function watch(page) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return dialog.accept();
  });
  return { errors, dialogs };
}

const rowLine = (r, held = r.held) =>
  JSON.stringify({ ...r.input, ...(held ? { _test: true } : {}), _expect: { department: r.label } });

test("slice targets in a saved check: a slice below its target fails it, and a slice with no rows is not judged", async ({
  page,
}) => {
  const ID = "harbor-channels";
  const { errors, dialogs } = watch(page);
  const savedDataset = async () =>
    JSON.parse(await readFile(path.join(app.workbenchDir, "datasets", `${ID}.json`), "utf8"));
  const rowsBox = await openBulk(page);
  const tuning = SLICE_ROWS.filter((r) => !r.held);

  await rowsBox.fill(SLICE_ROWS.map((r) => rowLine(r)).join("\n"));
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor channels");
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  const dataset = page.locator(`[data-dataset-id="${ID}"]`);
  await expect(dataset).toBeVisible();
  await page.locator("#bulk-run").click();
  await expect.poll(() => calls.length).toBe(SLICE_ROWS.length);

  const policy = page.locator("#policy");
  const sliceForm = policy.locator("#check-slice-form");
  const field = sliceForm.getByRole("combobox", { name: "Required slice field", exact: true });
  const value = sliceForm.getByRole("combobox", { name: "Required slice value", exact: true });

  await test.step("Save as a check offers top-level input fields of tuning rows, never labels or test markers", async () => {
    await expect(policy.getByRole("heading", { name: "Save as a check", exact: true })).toBeVisible();
    await expect(sliceForm.getByRole("heading", { name: "Required slices", exact: true })).toBeVisible();
    // Rows hold text, channel, _expect and, on the held-out row, _test: only the input fields are offered.
    await expect(field.locator("option")).toHaveText(["text", "channel"]);
    await field.selectOption("channel");
    // The held-out fax row is left out, so fax is not a value to choose.
    await expect(value.locator("option")).toHaveText(["email", "chat", "phone"]);
    for (const channel of ["email", "chat", "phone"]) {
      await field.selectOption("channel");
      await value.selectOption(channel);
      await sliceForm.getByRole("button", { name: "Add slice target", exact: true }).click();
    }
    // Every channel value has a target now, so only text is left to choose.
    await expect(field.locator("option")).toHaveText(["text"]);
    const target = (channel, label) =>
      sliceForm.getByRole("spinbutton", { name: `channel = ${channel}: ${label}`, exact: true });
    await expect(target("chat", "accurate, at least")).toHaveValue("90");
    await expect(target("chat", "automated, at least")).toHaveValue("0");
    // The guide's example: 95% accurate and 30% automated for channel = email.
    await target("email", "accurate, at least").fill("95");
    await target("email", "automated, at least").fill("30");

    await policy.getByRole("spinbutton", { name: "accurate when automated, at least", exact: true }).fill("80");
    await policy.getByRole("spinbutton", { name: "automated, at least", exact: true }).fill("90");
    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/workbench/checks") && res.ok()),
      policy.getByRole("button", { name: `Save check to ${ID}`, exact: true }).click(),
    ]);
    const { check } = await savedDataset();
    expect(check).toMatchObject({ gates: { department: 0.5 }, min_accuracy: 0.8, min_coverage: 0.9 });
    expect(check.slice_targets).toEqual([
      { field: "channel", value: "email", min_accuracy: 0.95, min_coverage: 0.3 },
      { field: "channel", value: "chat", min_accuracy: 0.9, min_coverage: 0 },
      { field: "channel", value: "phone", min_accuracy: 0.9, min_coverage: 0 },
    ]);
    await expect(dataset.getByText(/· 3 required slices · asks jev-1\.14\.0$/)).toBeVisible();
    await expect(dataset.locator("p").filter({ hasText: /^channel = / })).toHaveText([
      "channel = email: at least 95.0% accurate · 30% automated",
      "channel = chat: at least 90.0% accurate · 0% automated",
      "channel = phone: at least 90.0% accurate · 0% automated",
    ]);
  });

  const report = dataset.locator(".check-report");
  const sliceRows = report
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "required slice", exact: true }) })
    .locator("tbody tr");
  const accuracyStat = report
    .locator(".stat")
    .filter({ hasText: /^accuracy when automated/ })
    .locator("b");
  const chatCells = [
    "channel = chat5 rows · 5 labeled",
    "FailedAccuracy on automated rows is 60.0%, below the 90.0% target.",
    "60.0% / 90.0%",
    "100% / 0%",
  ];
  const chatReason = "Slice 'channel' = 'chat': Accuracy on automated rows is 60.0%, below the 90.0% target.";

  await test.step("Run check: the overall targets hold, but chat falls below its target and fails the check", async () => {
    const before = calls.length;
    await dataset.getByRole("button", { name: `Run check · ${tuning.length} calls`, exact: true }).click();
    await expect(report.getByText(`${tuning.length} rows · asked jev-1.14.0, reported jev-1.14.0`)).toBeVisible();
    // The check reruns the tuning rows only.
    expect(calls.slice(before)).toHaveLength(tuning.length);
    expect(
      calls
        .slice(before)
        .map((state) => state.text)
        .sort(),
    ).toEqual(tuning.map((r) => r.input.text).sort());
    await expect(report.locator(".badge").first()).toHaveText("Failed");
    const right = tuning.filter((r) => r.label === r.answer).length;
    await expect(accuracyStat).toHaveText(`${pct(right / tuning.length, 1)} ${interval(right, tuning.length)} meets`);
    await expect(sliceRows.nth(0).getByRole("cell")).toHaveText([
      "channel = email5 rows · 5 labeled",
      "Passed",
      "100.0% / 95.0%",
      "100% / 30%",
    ]);
    await expect(sliceRows.nth(1).getByRole("cell")).toHaveText(chatCells);
    await expect(sliceRows.nth(2).getByRole("cell")).toHaveText([
      "channel = phone1 rows · 1 labeled",
      "Passed",
      "100.0% / 90.0%",
      "100% / 0%",
    ]);
    await expect(report.getByRole("listitem")).toHaveText([chatReason]);
  });

  await test.step("With the phone row held out, its slice has no tuning rows and the check is Not judged", async () => {
    const heldPhone = SLICE_ROWS.map((r) => rowLine(r, r.held || r.input.channel === "phone"));
    await rowsBox.fill(heldPhone.join("\n"));
    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/workbench/datasets") && res.request().method() === "POST"),
      page.getByRole("button", { name: "Save rows and labels" }).click(),
    ]);
    const saved = await savedDataset();
    expect(saved.rows.filter((row) => row._test).map((row) => row.channel)).toEqual(["phone", "fax"]);
    expect(saved.check.slice_targets).toHaveLength(3); // re-saving keeps the check and its slice targets

    const rerun = tuning.filter((r) => r.input.channel !== "phone");
    const before = calls.length;
    await dataset.getByRole("button", { name: `Run check · ${rerun.length} calls`, exact: true }).click();
    await expect(report.getByText(`${rerun.length} rows · asked jev-1.14.0, reported jev-1.14.0`)).toBeVisible();
    expect(
      calls
        .slice(before)
        .map((state) => state.text)
        .sort(),
    ).toEqual(rerun.map((r) => r.input.text).sort());
    await expect(report.locator(".badge").first()).toHaveText("Not judged");
    await expect(sliceRows.nth(1).getByRole("cell")).toHaveText(chatCells);
    await expect(sliceRows.nth(2).getByRole("cell")).toHaveText([
      "channel = phone0 rows · 0 labeled",
      "Not judgedNo rows match this required slice.",
      "—",
      "—",
    ]);
    await expect(report.getByRole("listitem")).toHaveText([
      chatReason,
      "Slice 'channel' = 'phone': No rows match this required slice.",
    ]);
  });

  // Labels and test markers never reach the model.
  for (const state of calls) expect(Object.keys(state).sort()).toEqual(["channel", "text"]);
  expect(dialogs.filter((message) => !/^Replace/.test(message))).toEqual([]);
  expect(errors).toEqual([]);
});

test("Check on unseen rows cross-validates the tuned thresholds without calls and clears when its inputs change", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { errors, dialogs } = watch(page);
  const rowsBox = await openBulk(page);
  const start = calls.length;
  await rowsBox.fill(HOLDOUT.map((r) => rowLine(r)).join("\n"));
  await page.locator("#bulk-run").click();
  await expect.poll(() => calls.length).toBe(start + N);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();

  const cal = page.locator("#calibrate");
  const calHoldout = page.locator("#cal-holdout");
  const polHoldout = page.locator("#pol-holdout");
  const checkButton = (scope) => scope.getByRole("button", { name: "Check on unseen rows", exact: true });
  const bodyRows = (scope) => scope.locator("table tbody tr");
  const expectTable = async (scope, bound) => {
    await expect(scope.getByRole("heading", { name: "Check on unseen rows", exact: true })).toBeVisible();
    await expect(scope.locator("table thead th")).toHaveText([
      "target",
      "tuned on these rows",
      "on unseen rows",
      "change",
      "thresholds across folds",
    ]);
    const expected = [...[0.9, 0.95, 0.99].map((t) => holdoutRow(t, bound).cells), costRow()];
    await expect(bodyRows(scope)).toHaveCount(expected.length);
    for (const [i, cells] of expected.entries())
      await expect(bodyRows(scope).nth(i).getByRole("cell")).toHaveText(cells);
  };

  await test.step("Calibrate: tuned against unseen accuracy, Below target, and the thresholds across folds", async () => {
    // The data does what the guide describes: 99% falls short on rows the thresholds never saw.
    expect(holdoutRow(0.99, "estimate").below).toBe(true);
    await expect(cal.getByRole("heading", { name: "Calibrate", exact: true })).toBeVisible();
    await checkButton(calHoldout).click();
    await expectTable(calHoldout, "estimate");
    await expect(calHoldout.getByText("Below target", { exact: true }).first()).toBeVisible();
    await expect(calHoldout).toContainText(
      "Each of 5 folds was tuned on the other labeled rows, then routed its own rows, which its thresholds never saw.",
    );
    await expect(calHoldout).toContainText(
      "The lowest-cost row searches each fold for its cheapest thresholds at $2.00 a review and $20.00 a mistake",
    );
  });

  await test.step("Policy's check on unseen rows, with one gate, reports the same", async () => {
    await checkButton(polHoldout).click();
    await expectTable(polHoldout, "estimate");
  });

  await test.step("Targets at 95% confidence: the full set shows 90%, but no fold has the rows to", async () => {
    const lower = holdoutRow(0.9, "lower");
    expect(lower.whole).toBe(99);
    expect(lower.unreached).toBe(FOLDS);
    await cal
      .getByRole("combobox", { name: "What must reach a target accuracy" })
      .selectOption({ label: "targets at 95% confidence" });
    // Changing the target basis clears the check until it is run again.
    await expect(checkButton(calHoldout)).toBeEnabled();
    await expect(calHoldout.getByRole("table")).toHaveCount(0);
    await checkButton(calHoldout).click();
    await expectTable(calHoldout, "lower");
    await expect(bodyRows(calHoldout).nth(0).getByRole("cell").first()).toHaveText("90% at 95% confidence");
    await expect(calHoldout).toContainText("Each of 5 folds was tuned at 95% confidence on the other labeled rows");
  });

  await test.step("Changing a label clears both checks; changing a price clears it again", async () => {
    await expect(polHoldout.getByRole("table")).toBeVisible();
    await page
      .locator("#bulk-table")
      .getByRole("combobox", { name: "Label for row 1", exact: true })
      .selectOption(wrongFor(HOLDOUT[0].label));
    for (const scope of [calHoldout, polHoldout]) {
      await expect(checkButton(scope)).toBeEnabled();
      await expect(scope.getByRole("table")).toHaveCount(0);
    }
    await checkButton(calHoldout).click();
    await expect(calHoldout.getByRole("table")).toBeVisible();
    await page.locator("#costs").getByRole("spinbutton", { name: "Cost of one review", exact: true }).fill("3");
    await expect(checkButton(calHoldout)).toBeEnabled();
    await expect(calHoldout.getByRole("table")).toHaveCount(0);
    // The costs are repriced before the page closes.
    await expect(
      page.locator("#cal-cost").getByRole("heading", { name: "Cost at $3.00 a review and $20.00 a mistake" }),
    ).toBeVisible();
  });

  // Every check reused the Bulk answers: no call beyond the run.
  expect(calls).toHaveLength(start + N);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);
});

test("Check on unseen rows explains what it needs with too few labeled rows or distinct inputs", async ({ page }) => {
  const { errors } = watch(page);
  const rowsBox = await openBulk(page);
  const calHoldout = page.locator("#cal-holdout");
  const run = async (rows) => {
    await rowsBox.fill(rows.map((r) => rowLine(r)).join("\n"));
    await page.locator("#bulk-run").click();
    await expect(
      page.locator("#bulk-table").getByRole("heading", { name: `${rows.length} of ${rows.length} rows` }),
    ).toBeVisible();
  };

  await run(HOLDOUT.slice(0, 8));
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  let before = calls.length;
  await calHoldout.getByRole("button", { name: "Check on unseen rows", exact: true }).click();
  await expect(
    calHoldout.getByText("Needs at least 10 valid labeled rows to hold some out (8 labeled)."),
  ).toBeVisible();
  expect(calls).toHaveLength(before);

  // Twelve labeled rows, but three copies each of four inputs: copies stay in one fold, so they cannot fill five.
  await run([0, 1, 2].flatMap(() => HOLDOUT.slice(0, 4)));
  before = calls.length;
  await calHoldout.getByRole("button", { name: "Check on unseen rows", exact: true }).click();
  await expect(
    calHoldout.getByText(
      "Needs at least 5 distinct labeled inputs for 5 folds (4 distinct). Exact duplicate inputs must stay together; label more distinct inputs.",
    ),
  ).toBeVisible();
  expect(calls).toHaveLength(before);
  expect(errors).toEqual([]);
});
