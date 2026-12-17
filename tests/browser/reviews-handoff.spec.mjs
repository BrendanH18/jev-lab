import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { startBrowserApp, servedPath } from "./app.mjs";

const calls = [];
let app;
let topics = new Map();
const heldReviews = new Set();

function runPython(args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "uv",
      ["run", "--offline", "--locked", "python", ...args],
      {
        env: {
          ...process.env,
          TYPESAFE_API_KEY: "sk-browser-test",
          TYPESAFE_BASE_URL: app.stubUrl,
          JEV_LAB_BUDGET_USD: "2",
          JEV_LAB_RPM: "120",
          NO_PROXY: "127.0.0.1",
          no_proxy: "127.0.0.1",
        },
        timeout: 15_000,
      },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: error?.code ?? 0, stdout, stderr });
      },
    );
    child.stdin.on("error", reject);
    child.stdin.end(input);
  });
}

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    const text = request.state.review.text;
    const topic = topics.get(text) || "cafe_service";
    // Confidence straddles the gate at 0.80. Top probability clears it for every row.
    const confidence = heldReviews.has(text) ? 0.79 : 0.8;
    const probabilities = { [topic]: 0.9, other: 0.1 };
    const score = (id, level) => ({
      type: "score",
      score: level,
      legend: Object.fromEntries(request.questions[id].criteria.entries()),
      probabilities: { [level]: 1 },
      confidence: 1,
    });
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: {
          topic: { type: "choice", choice: topic, probabilities, confidence },
          severity: score("severity", 0),
          tone: score("tone", 4),
          safety: { type: "noul", noul: calls.length === 1 ? 0.12 : 0.34 },
          wants_reply: { type: "noul", noul: 0.02 },
          about_us: { type: "noul", noul: 0.99 },
        },
        usage: { input_tokens: 100, output_tokens: 6 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Reviews to Workbench produces a runnable gate and CI check", async ({ context, page, request }, testInfo) => {
  const errors = [];
  const watchErrors = (tab) => {
    tab.on("pageerror", (error) => errors.push(error.message));
    tab.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
  };
  watchErrors(page);
  context.on("page", watchErrors);

  await page.goto(`${app.base}/reviews`);
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  await expect(
    await request.post(`${app.base}/api/workbench/datasets`, {
      headers: { "X-Jev-Token": token },
      data: {
        name: "Support rules",
        rows: [{ text: "The order arrived late" }],
        questions: {
          refund: { type: "noul", instructions: "Does the customer want a refund?" },
          urgent: { type: "noul", instructions: "Does the message need a reply today?" },
        },
        rules: "if refund = yes then urgent = yes",
      },
    }),
  ).toBeOK();
  const text = "The team at Harbor Coffee made a great cappuccino and found us a table.";
  await page.getByRole("textbox", { name: "Review", exact: true }).fill(text);
  await page.getByRole("button", { name: "Triage review" }).click();
  await page.getByRole("button", { name: "Inspect JSON" }).click();
  const inspect = page.getByRole("dialog", { name: "Request inspector" });
  const trace = inspect.getByRole("region", { name: "Request and response JSON" });
  const { state, questions } = JSON.parse(await trace.textContent());
  expect(state.review.text).toBe(text);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ state, questions });

  const [workbench] = await Promise.all([
    page.waitForEvent("popup"),
    inspect.getByRole("button", { name: "Open in Workbench" }).click(),
  ]);
  await expect(workbench).toHaveURL(`${app.base}/workbench#build`);
  await expect(workbench.getByText("Opened from Reviews", { exact: true })).toBeVisible();
  const stateEditor = workbench.getByRole("textbox", { name: "Request state" });
  expect(JSON.parse(await stateEditor.inputValue())).toEqual(state);
  await workbench.getByRole("button", { name: "Raw JSON", exact: true }).click();
  const questionEditor = workbench.getByRole("textbox", { name: "Questions as JSON" });
  const handedQuestions = JSON.parse(await questionEditor.inputValue());
  expect(handedQuestions).toEqual(questions);
  expect(Object.keys(handedQuestions.topic.criteria)).toEqual(Object.keys(questions.topic.criteria));
  await expect(workbench.getByText(/^Press Run\./)).toBeVisible();
  await expect(workbench.getByRole("button", { name: "Inspect JSON" })).toHaveCount(0);
  expect(calls).toHaveLength(1);

  await workbench.getByRole("button", { name: "Run", exact: true }).click();
  await expect(workbench.getByText("34.0%", { exact: true })).toBeVisible();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(Object.keys(calls[1].questions.topic.criteria)).toEqual(Object.keys(calls[0].questions.topic.criteria));

  const rows = (await readFile(new URL("../../data/samples/reviews.jsonl", import.meta.url), "utf8")).trim();
  const inputs = rows.split("\n").map((row) => JSON.parse(row));
  topics = new Map(inputs.map((row) => [row.review.text, row._expect.topic]));

  const guidePanel = workbench.locator("#workbench-guide");
  await guidePanel.getByText(/Workbench guide · from questions/).click();
  await expect(guidePanel.getByText(/Load labeled review rows/)).toContainText("Current Build questions");
  await expect(guidePanel.getByText(/Sample: support triage/)).toHaveCount(0);
  await guidePanel.getByRole("button", { name: "Open rows", exact: true }).click();
  const bulkRows = workbench.locator("#bulk-rows");
  const editor = bulkRows.getByRole("textbox");
  const loadSamples = bulkRows.getByRole("button", { name: "Load labeled review rows" });
  const support = workbench.locator('[data-dataset-id="support-rules"]');
  await support.getByRole("button", { name: "Load", exact: true }).click();
  const supportQuestions = workbench.getByText(/^Saved with “Support rules”/).locator("input");
  await expect(supportQuestions).toBeChecked();
  const saveQuestionsLabel = workbench.getByText("Save the selected questions with the rows", { exact: true });
  const saveQuestions = saveQuestionsLabel.locator("input");
  await saveQuestionsLabel.click();
  await editor.fill("An unsaved review");
  let replace = false;
  const prompts = [];
  const confirmReplacement = async (dialog) => {
    const message = dialog.message();
    prompts.push(message);
    if (replace || message.includes("consistency rules")) await dialog.accept();
    else await dialog.dismiss();
  };
  workbench.on("dialog", confirmReplacement);
  await loadSamples.click();
  await expect.poll(() => prompts.length).toBe(2);
  expect(prompts[0]).toContain("clear the current consistency rules");
  expect(prompts[1]).toContain("Rows and labels you have not saved will be lost");
  await expect(editor).toHaveValue("An unsaved review");
  await expect(supportQuestions).toBeChecked();
  await expect(saveQuestions).not.toBeChecked();
  replace = true;
  await loadSamples.click();
  await expect(editor).toHaveValue(rows);
  await expect(saveQuestions).toBeChecked();
  workbench.off("dialog", confirmReplacement);
  await expect(
    workbench.locator("label").filter({ hasText: "Current Build questions" }).locator("input"),
  ).toBeChecked();
  expect(calls).toHaveLength(2);
  await workbench.getByRole("textbox", { name: "Dataset name" }).fill("Review topics");
  const saveUrl = "**/api/workbench/datasets/preview";
  let finishSave;
  const saving = new Promise((resolve) => {
    finishSave = resolve;
  });
  await workbench.route(saveUrl, async (route) => {
    await saving;
    await route.continue();
  });
  const run = workbench.getByRole("button", { name: "Run 4 rows", exact: true });
  try {
    await workbench.getByRole("button", { name: "Save rows and labels" }).click();
    await expect(workbench.getByRole("button", { name: "Saving rows and labels…" })).toBeDisabled();
    await expect(run).toBeDisabled();
  } finally {
    finishSave();
  }
  const dataset = workbench.locator('[data-dataset-id="review-topics"]');
  await expect(dataset.getByText("loaded", { exact: true })).toBeVisible();
  const ruleEffects = "**/js/workbench-policy-rule-effects.js";
  const requests = [];
  workbench.on("request", (request) => requests.push(servedPath(request.url())));
  await run.click();
  const policy = workbench.locator("#policy");
  await expect(policy.getByRole("heading", { name: "Policy", exact: true })).toBeVisible();
  await expect(policy.locator(".pol-gate input:checked")).toHaveCount(1);
  await expect(policy.getByRole("checkbox", { name: "topic choice", exact: true })).toBeChecked();
  await policy.getByRole("slider", { name: "Minimum confidence for topic", exact: true }).fill("0.8");
  expect(requests).not.toContain("/js/workbench-policy-rule-effects.js");
  const loadingEffects = workbench.waitForRequest(ruleEffects);
  await policy.getByText("Rule effects", { exact: true }).click();
  await loadingEffects;
  await expect(policy.getByText(/^Coverage with gates alone/)).toBeVisible();
  expect(calls).toHaveLength(6);
  await policy.getByRole("button", { name: "Export as a module", exact: true }).click();
  const download = workbench.waitForEvent("download");
  await workbench.getByRole("button", { name: "Download gate.py", exact: true }).click();
  const gate = await download;
  expect(gate.suggestedFilename()).toBe("gate.py");
  const gatePath = testInfo.outputPath("gate.py");
  await gate.saveAs(gatePath);
  await policy.getByRole("spinbutton", { name: "accurate when automated, at least" }).fill("75");
  await policy.getByRole("spinbutton", { name: "automated, at least", exact: true }).fill("50");
  await policy.getByRole("button", { name: "Save check to review-topics", exact: true }).click();
  const rerun = dataset.getByRole("button", { name: /^Run check · 4 calls$/ });
  await expect(rerun).toBeVisible();
  expect(calls.slice(2).map(({ state }) => state)).toEqual(
    expect.arrayContaining(inputs.map(({ shop, review }) => ({ shop, review }))),
  );
  expect(calls).toHaveLength(6);
  await rerun.click();
  await expect(dataset.getByText("Passed", { exact: true })).toBeVisible();
  expect(calls).toHaveLength(10);
  expect(calls.slice(6)).toEqual(expect.arrayContaining(calls.slice(2, 6)));

  // A sample response arriving after a fresh Bulk run must leave that run's answers in place.
  let releaseSample;
  const delayedSample = new Promise((resolve) => {
    releaseSample = resolve;
  });
  const sampleUrl = "**/api/workbench/bulk/sample/reviews";
  await workbench.route(sampleUrl, async (route) => {
    await delayedSample;
    await route.continue();
  });
  await Promise.all([workbench.waitForRequest(sampleUrl), loadSamples.click()]);
  await Promise.all([workbench.waitForResponse("**/api/workbench/bulk"), run.click()]);
  await expect(run).toBeEnabled();
  releaseSample();
  await expect(workbench.getByText(/Bulk ran while the review rows were loading/)).toBeVisible();
  await expect(policy.getByRole("heading", { name: "Policy", exact: true })).toBeVisible();
  expect(calls).toHaveLength(14);
  expect(errors).toEqual([]);

  await test.step("The downloaded gate routes the sample rows against the loopback model", async () => {
    heldReviews.add(inputs[3].review.text);
    const start = calls.length;
    const result = await runPython([gatePath], `${rows}\n`);
    expect(result.code, result.stderr).toBe(0);
    const decisions = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(decisions).toMatchObject(
      inputs.map(({ _expect, shop, review }, index) => ({
        row: { shop, review },
        route: index === 3 ? "review" : "auto",
        held: index === 3 ? ["topic"] : [],
        answers: { topic: _expect.topic },
      })),
    );
    expect(calls.slice(start)).toHaveLength(4);
    expect(calls.slice(start)).toEqual(expect.arrayContaining(calls.slice(2, 6)));
  });

  await test.step("The browser-saved check passes or fails CI according to the coverage target", async () => {
    const checkArgs = ["tests/browser/run_check.py", app.workbenchDir, "review-topics", "--format", "json"];
    for (const { status, code, automated, hold } of [
      { status: "pass", code: 0, automated: 3, hold: [] },
      { status: "fail", code: 1, automated: 1, hold: [inputs[1], inputs[2]] },
    ]) {
      for (const { review } of hold) heldReviews.add(review.text);
      const start = calls.length;
      const result = await runPython(checkArgs);
      expect(result.code, result.stderr || result.stdout).toBe(code);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status,
        checks: [
          {
            id: "review-topics",
            status,
            answered: 4,
            automated,
            targets: {
              accuracy: { ok: true, value: 1, target: 0.75 },
              coverage: { ok: status === "pass", value: automated / 4, target: 0.5 },
            },
          },
        ],
        usage: { live_calls: 4 },
      });
      expect(calls.slice(start)).toHaveLength(4);
      expect(calls.slice(start)).toEqual(expect.arrayContaining(calls.slice(2, 6)));
    }
  });
});
