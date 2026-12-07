import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Send review a short list: answer sets". Twenty synthetic Harbor Coffee Co. messages with
// labels; the stub states each row's probabilities. The expected cut and intervals are computed here from the guide's
// formula and the Wilson interval, independently of jev/answersets.py.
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
// [text, channel, label, P(billing), P(shipping), P(returns)]
const ROWS = [
  ["Refund the duplicate charge on order 2001", "email", "billing", 0.9, 0.06, 0.04],
  ["Why was I billed twice for my bean subscription?", "chat", "billing", 0.9, 0.06, 0.04],
  ["Please send a copy of my March invoice", "email", "billing", 0.9, 0.04, 0.06],
  ["My gift card balance looks wrong", "chat", "billing", 0.9, 0.06, 0.04],
  ["Where is my parcel? Tracking stopped on Monday", "email", "shipping", 0.06, 0.9, 0.04],
  ["Can you ship my order to my office instead?", "chat", "shipping", 0.04, 0.9, 0.06],
  ["The courier left my box at the wrong door", "email", "shipping", 0.06, 0.9, 0.04],
  ["Please hold my delivery while I am away", "chat", "shipping", 0.04, 0.9, 0.06],
  ["I want to return an unopened bag of beans", "email", "returns", 0.06, 0.04, 0.9],
  ["The grinder I received does not turn on", "chat", "returns", 0.04, 0.06, 0.9],
  ["How do I send back the wrong mug size?", "email", "returns", 0.06, 0.04, 0.9],
  ["My kettle arrived with a cracked lid", "chat", "returns", 0.04, 0.06, 0.9],
  ["Can I get store credit for the late delivery fee?", "email", "billing", 0.7, 0.2, 0.1],
  ["The order was late and I was still charged for express", "chat", "billing", 0.5, 0.45, 0.05],
  ["My package came back to you, please resend it", "email", "shipping", 0.05, 0.5, 0.45],
  ["The beans were stale, can I swap them for another roast?", "chat", "returns", 0.05, 0.45, 0.5],
  ["Refund the shipping on my damaged order", "email", "billing", 0.5, 0.05, 0.45],
  ["Send a replacement filter; mine never arrived", "chat", "shipping", 0.05, 0.4, 0.55],
  ["I returned the scale but have no refund yet", "email", "billing", 0.45, 0.1, 0.45],
  ["Cancel the second machine I ordered by mistake", "chat", "billing", 0.1, 0.85, 0.05],
];
const probabilities = new Map(
  ROWS.map(([text, , , ...p]) => [text, Object.fromEntries(OPTIONS.map((option, i) => [option, p[i]]))]),
);

// The guide's split conformal cut: 1 minus the ceil((n + 1) * coverage)-th smallest score, where a score is
// 1 - P(label); null when there are too few rows.
function conformalCut(coverage) {
  const scores = ROWS.map(([text, , label]) => 1 - probabilities.get(text)[label]).sort((a, c) => a - c);
  const k = Math.ceil((ROWS.length + 1) * coverage - 1e-9);
  return k > scores.length ? null : 1 - scores[k - 1];
}
const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
// The 95% Wilson interval as the panel shows it, "72%–100%".
function wilson(correct, n) {
  const z = 1.959964;
  const p = correct / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const denom = 1 + (z * z) / n;
  const low = correct === 0 ? 0 : (centre - spread) / denom;
  const high = correct === n ? 1 : (centre + spread) / denom;
  return `${pct(low)}–${pct(high)}`;
}
const withWilson = (correct, n) => `${pct(correct / n, 1)} ${wilson(correct, n)}`;

const calls = [];
let app;

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    const probs = probabilities.get(request.state.text);
    const choice = OPTIONS.reduce((best, option) => (probs[option] > probs[best] ? option : best));
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { department: { type: "choice", choice, probabilities: probs, confidence: probs[choice] } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Answer sets fit the guide's cut, attach it to a saved check, and clear it when labels change", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("dialog", (dialog) => dialog.accept());

  // A labeled Bulk run, saved as a dataset with its question so Policy can save a check.
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const input = ROWS.map(([text, channel, label]) => JSON.stringify({ text, channel, _expect: { department: label } }));
  await page.locator("#bulk-rows").getByRole("textbox").fill(input.join("\n"));
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor answer sets");
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  const dataset = page.locator('[data-dataset-id="harbor-answer-sets"]');
  await expect(dataset).toBeVisible();
  await page.locator("#bulk-run").click();
  await expect.poll(() => calls.length).toBe(ROWS.length);
  // Labels stay out of every model request: the state is the row's input fields only. Rows run concurrently.
  const byText = (a, c) => a.text.localeCompare(c.text);
  expect(calls.map(({ state }) => state).sort(byText)).toEqual(
    ROWS.map(([text, channel]) => ({ text, channel })).sort(byText),
  );

  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const panel = page.locator("#answer-sets");
  await expect(panel.getByRole("heading", { name: "Answer sets", exact: true })).toBeVisible();
  await expect(panel.getByText("for “department”, the question Calibrate shows; no extra calls")).toBeVisible();
  // "below Calibrate"
  expect(
    await page.evaluate(
      () =>
        document.querySelector("#calibrate").compareDocumentPosition(document.querySelector("#answer-sets")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ),
  ).toBeTruthy();

  const coverage = panel.getByRole("combobox", { name: "How often a set must hold the right answer" });
  await expect(coverage.getByRole("option")).toHaveText(
    ["80%", "90%", "95%", "99%"].map((share) => `hold the right answer ${share} of the time`),
  );
  await expect(coverage).toHaveValue("0.9");

  // 90% with n = 20: the 19th smallest score, which is the second-lowest P(label), 0.4.
  const cut90 = conformalCut(0.9);
  expect(cut90).toBeCloseTo(0.4, 12);
  await expect(panel.getByText(`≥ ${cut90.toFixed(3)}`, { exact: true })).toBeVisible();
  // Fourteen rows have one answer at or above 0.4 (one of them wrong); six have two, and none has every option.
  await expect(panel.getByText("1 answer: 14", { exact: true })).toBeVisible();
  await expect(panel.getByText("2 answers: 6", { exact: true })).toBeVisible();
  await expect(panel.getByText(/^every option: /)).toHaveCount(0);
  await expect(panel.getByRole("row", { name: /^on these rows / }).getByRole("cell")).toHaveText([
    "on these rows",
    withWilson(19, 20),
    `70% · ${pct(13 / 14, 1)} right ${wilson(13, 14)}`,
    "6 short · 0 every option",
    "2.0 of 3 options",
  ]);
  // At least ten labeled rows: the same numbers on unseen rows, five folds.
  await expect(panel.getByRole("row", { name: /^on unseen rows, 5 folds / })).toBeVisible();
  const shortList = panel
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "the set", exact: true }) });
  await expect(panel.getByRole("heading", { name: "Rows a person would choose for, from a short list" })).toBeVisible();
  await expect(shortList.getByRole("row")).toHaveCount(1 + 6);
  const replacement = shortList.getByRole("row").filter({ hasText: "Send a replacement filter" });
  await expect(replacement.locator(".chip")).toHaveText(["returns 55%", "shipping 40%"]);
  await expect(panel.locator("#sets-code")).toContainText(`CUT = ${cut90}\n`);

  // By slice: how often the sets hold the right answer for each channel.
  await panel.getByRole("combobox", { name: "Field to slice by" }).selectOption("channel");
  await expect(panel.getByRole("heading", { name: "By slice", exact: true })).toBeVisible();
  await expect(panel.getByRole("row", { name: /^email / }).getByRole("cell")).toHaveText([
    "email",
    "10",
    withWilson(10, 10),
    "7 · 70%",
    withWilson(7, 7),
    "",
  ]);
  await expect(panel.getByRole("row", { name: /^chat / }).getByRole("cell")).toHaveText([
    "chat",
    "10",
    withWilson(9, 10),
    "7 · 70%",
    withWilson(6, 7),
    "",
  ]);
  await expect(panel.getByText("Holds it less often")).toHaveCount(0);

  // 95% takes the largest score; 99% needs 99 labeled rows, more than these 20.
  await coverage.selectOption("0.95");
  await expect(panel.getByText(`≥ ${conformalCut(0.95).toFixed(3)}`, { exact: true })).toBeVisible();
  await coverage.selectOption("0.99");
  expect(conformalCut(0.99)).toBeNull();
  await expect(
    panel.getByText(
      "A set that holds the right answer 99% of the time needs at least 99 labeled rows, and “department” has 20.",
    ),
  ).toBeVisible();
  const attach = panel.getByRole("button", { name: "Attach department's cut to Policy export and check" });
  await expect(attach).toBeDisabled();
  await coverage.selectOption("0.9");
  await expect(panel.getByText(`≥ ${cut90.toFixed(3)}`, { exact: true })).toBeVisible();

  // Attach the cut to Policy, then save the check and export the module with it.
  await attach.click();
  const attached = `department ≥ ${cut90.toFixed(3)} (target 90% coverage)`;
  await expect(panel.getByText(attached, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Save check to harbor-answer-sets", exact: true }).click();
  await expect(
    dataset.getByText(`Review shortlists: ${attached}. Thresholds and rules still decide automation.`),
  ).toBeVisible();
  const text = await readFile(`${app.workbenchDir}/datasets/harbor-answer-sets.json`, "utf8");
  const saved = JSON.parse(text);
  expect(saved.check.answer_sets).toEqual({ department: { cut: expect.closeTo(cut90, 9), coverage: 0.9 } });
  // Never the model's answers: the file holds the rows as typed, with their labels, and the cut.
  expect(saved.rows).toEqual(input.map((line) => JSON.parse(line)));
  expect(text).not.toContain("probabilities");
  expect(text).not.toContain('"answers"');

  await page.getByRole("button", { name: "Export as a module", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Gate as code · Policy's gate" })).toBeVisible();
  await expect(page.locator("#gate-code")).toContainText(
    /ANSWER_SETS = \{\s*'department': \{\s*'cut': 0\.4,\s*'coverage': 0\.9\s*\}\s*\}/,
  );

  // Changing a label clears the attached cut so it can be fitted again.
  const firstLabel = page.locator("#bulk-table").getByRole("combobox", { name: "Label for row 1", exact: true });
  await firstLabel.selectOption("shipping");
  await expect(panel.getByRole("button", { name: "Remove department's attached answer set" })).toHaveCount(0);
  await expect(panel.getByText(attached, { exact: true })).toHaveCount(0);
  await expect(attach).toBeEnabled();

  // Answer sets reuse the Bulk answers: no call beyond the run.
  expect(calls).toHaveLength(ROWS.length);
  expect(errors).toEqual([]);
});
