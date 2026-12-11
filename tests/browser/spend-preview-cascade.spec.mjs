// Two Workbench guide sections as a reader follows them (docs/workbench.md): "Preview the spend before a paid run"
// and Compare's "Cascade".
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

const UPPER_BOUND =
  "Upper bound, not a measured cost: the most each call can hold against the session budget. No model call was made to estimate it.";
const REFUND = { refund: { type: "noul", instructions: "Does `text` ask for a refund?" } };

// The preview line sits next to its run button.
const previewBy = (page, run) => page.locator(`${run} ~ [aria-live="polite"]`);
const hover = async (line) => (await line.getAttribute("title")).split("\n");
const dollars = (text) => [...(text || "").matchAll(/\$(\d+(?:\.\d+)?)/g)].map((match) => Number(match[1]));
const jsonRows = (rows) => rows.map((row) => JSON.stringify(row)).join("\n");

// Replace Build's questions through Raw JSON, then open Bulk, which asks them of every row.
async function buildQuestions(page, questions) {
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(questions));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
}

async function openCompare(page) {
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByRole("tab", { name: "Compare", exact: true }).click();
}

test("the spend preview counts a run's calls, bounds their cost and refreshes without a model call", async ({
  page,
}) => {
  const calls = [];
  const app = await startBrowserApp(
    (body) => {
      calls.push(body);
      return [500, { detail: { message: "Unexpected model call" } }];
    },
    { models: ["jev-1.14.0", "jev-1.13.0"] },
  );
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${app.base}/workbench#build`);
    await buildQuestions(page, REFUND);

    // Bulk sends test rows with the tuning rows, so its preview counts all three and leaves none out.
    const rows = [
      { text: "Please refund my duplicate charge for the Harbor House Blend." },
      { text: "When does the Pier Roast subscription renew?" },
      { text: "My grinder arrived cracked and I want my money back.", _test: true },
    ];
    const box = page.locator("#bulk-rows").getByRole("textbox");
    await box.fill(jsonRows(rows));
    const bulk = previewBy(page, "#bulk-run");
    await expect(bulk).toHaveText(/^3 calls · ≤ \$0\.0\d+ · fits the \$2\.00 left in this session's budget$/);
    expect(await hover(bulk)).toEqual([
      UPPER_BOUND,
      expect.stringMatching(/^rows: 3 calls to jev-1\.14\.0, ≤ \$0\.0\d+$/),
    ]);
    const [threeRows] = dollars(await bulk.textContent());
    expect(dollars((await hover(bulk))[1])).toEqual([threeRows]); // the one part is the whole bound

    await test.step("it refreshes after the rows, the questions and the model change", async () => {
      await box.fill(jsonRows([...rows, { text: "Is the Dockside Dark back in stock?" }]));
      await expect(bulk).toHaveText(/^4 calls · ≤ \$0\.0\d+ · fits the \$2\.00 left in this session's budget$/);
      const [fourRows] = dollars(await bulk.textContent());
      expect(fourRows).toBeGreaterThan(threeRows);

      // Every call carries every question, so a second question raises the bound and keeps the count.
      await buildQuestions(page, {
        ...REFUND,
        damaged: { type: "noul", instructions: "Does `text` report a damaged or broken product?" },
      });
      await expect.poll(async () => dollars(await bulk.textContent())[0] ?? 0).toBeGreaterThan(fourRows);
      await expect(bulk).toHaveText(/^4 calls · ≤ /);

      // Bulk's request names no model, so a preview kept from a moment ago must not answer for the new one.
      await page.locator("#key-pill").click();
      await page.getByRole("combobox", { name: "Model", exact: true }).selectOption("jev-1.13.0");
      await expect(page.locator("#key-pill")).toContainText("jev-1.13.0");
      await page.keyboard.press("Escape");
      await expect(bulk).toHaveAttribute("title", /\nrows: 4 calls to jev-1\.13\.0, ≤ \$0\.0\d+$/);
    });

    await test.step("Compare leaves test rows out and counts each variant's calls", async () => {
      await openCompare(page);
      const topic = {
        topic: {
          type: "choice",
          instructions: "What is `text` about?",
          criteria: { refund: "Money back for an order", other: "Anything else" },
        },
      };
      await page.getByLabel("Variant A questions as JSON").fill(JSON.stringify(topic));
      await page.getByLabel("Variant B questions as JSON").fill(JSON.stringify(topic));
      const compare = previewBy(page, "#cmp-run");
      await expect(compare).toHaveText(/^6 calls · ≤ \$0\.0\d+ · fits the \$2\.00 left in this session's budget$/);
      const part = (name, count, model) =>
        expect.stringMatching(`^${name}: ${count} calls to ${model}, ≤ \\$0\\.0\\d+$`);
      const leftOut = "1 test row left out, as the run leaves them out";
      expect(await hover(compare)).toEqual([
        UPPER_BOUND,
        part("variant A", 3, "jev-1\\.13\\.0"),
        part("variant B", 3, "jev-1\\.13\\.0"),
        leftOut,
      ]);

      await page.getByLabel("Variant B model").fill("jev-1.14.0");
      await expect(compare).toHaveAttribute("title", /\nvariant B: 3 calls to jev-1\.14\.0, /);
      // A variant that averages over both option orders asks twice per row.
      await page.getByLabel("How variant B asks").selectOption("both");
      await expect(compare).toHaveText(/^9 calls · ≤ /);
      expect(await hover(compare)).toEqual([
        UPPER_BOUND,
        part("variant A", 3, "jev-1\\.13\\.0"),
        part("variant B, both orders", 6, "jev-1\\.14\\.0"),
        leftOut,
      ]);
    });

    expect(calls).toEqual([]); // estimating never asked the model
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test("a preview above the budget left warns, and the run starts only after you confirm", async ({ page }) => {
  const calls = [];
  // The budget fits a few short rows and is far below one very long row's upper bound.
  const app = await startBrowserApp(
    ({ state }) => {
      calls.push(state.text);
      return [
        200,
        {
          model: "jev-1.14.0",
          answers: { refund: { type: "noul", noul: 0.9 } },
          usage: { input_tokens: 100, output_tokens: 1 },
        },
      ];
    },
    { budgetUsd: 0.0005 },
  );
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const dialogs = [];
    let start = false;
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      return start ? dialog.accept() : dialog.dismiss();
    });
    const runs = [];
    page.on("request", (request) => {
      if (/\/api\/workbench\/(bulk|compare)$/.test(request.url())) runs.push(request.url());
    });

    await page.goto(`${app.base}/workbench#build`);
    await buildQuestions(page, REFUND);
    const short = ["Please refund my duplicate charge.", "When will my Pier Roast order arrive?"];
    const long = "Harbor Coffee Co. order note. ".repeat(3400); // about 100,000 characters
    const box = page.locator("#bulk-rows").getByRole("textbox");
    const run = page.locator("#bulk-run");
    const line = previewBy(page, "#bulk-run");
    await box.fill(jsonRows(short.map((text) => ({ text }))));
    await expect(line).toHaveText(/^2 calls · ≤ \$0\.0\d+ · fits the \$0\.00050 left in this session's budget$/);
    const calm = await line.evaluate((el) => getComputedStyle(el).color);

    await box.fill(jsonRows([...short, long].map((text) => ({ text }))));
    await expect(line).toHaveText(/^3 calls · ≤ \$0\.00\d+ · more than the \$0\.00050 left in this session's budget$/);
    await expect(line).not.toHaveCSS("color", calm); // the warning color
    const [bound, left] = dollars(await line.textContent());
    expect(bound).toBeGreaterThan(left);
    expect(await hover(line)).toEqual([
      UPPER_BOUND,
      expect.stringMatching(/^rows: 3 calls to jev-1\.14\.0, ≤ \$0\.00\d+$/),
      "The upper bound is more than the budget left. The guard stops the run when the budget is spent, so the rows after that get no answer.",
    ]);

    // Declining the confirmation sends nothing.
    await run.click();
    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0]).toMatch(
      /^This run makes up to 3 live calls and may cost up to \$0\.00\d+ \(an upper bound, not a measured cost\), more than the \$0\.00050 left in this session's budget\. .* Start it anyway\?$/,
    );
    await expect(run).toHaveText("Run 3 rows");
    await expect(run).toBeEnabled();
    expect(runs).toEqual([]);
    expect(calls).toEqual([]);

    // Accepting it runs: the short rows fit the budget, and the budget stops the long row, which gets no answer.
    start = true;
    await run.click();
    const table = page.locator("#bulk-table");
    await expect(table.getByRole("heading", { name: "2 of 3 rows" })).toBeVisible();
    await expect(
      page.getByRole("alert").filter({ hasText: /^This server run has spent its \$\d+\.\d+ budget/ }),
    ).toBeVisible();
    await expect(table.getByRole("button", { name: "Retry 1 selected row" })).toBeVisible();
    expect(dialogs).toHaveLength(2);
    expect(runs).toHaveLength(1);
    expect([...calls].sort()).toEqual([...short].sort());

    await test.step("Compare's Run asks the same way", async () => {
      start = false;
      await openCompare(page);
      await page.getByLabel("Variant A questions as JSON").fill(JSON.stringify(REFUND));
      await page.getByLabel("Variant B questions as JSON").fill(JSON.stringify(REFUND));
      await expect(previewBy(page, "#cmp-run")).toHaveText(
        /^6 calls · ≤ \$0\.00\d+ · more than the \$0\.0004\d left in this session's budget$/,
      );
      const both = page.locator("#cmp-run");
      await both.click();
      await expect.poll(() => dialogs.length).toBe(3);
      expect(dialogs[2]).toMatch(/^This run makes up to 6 live calls and may cost up to \$0\.00\d+ /);
      await expect(both).toHaveText("Run 3 rows × 2 variants");
      await expect(both).toBeEnabled();
      expect(runs).toHaveLength(1);
      expect(calls).toHaveLength(2);
    });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test("a run that cannot be estimated shows no preview and asks before it runs", async ({ page }) => {
  const calls = [];
  const app = await startBrowserApp((body) => {
    calls.push(body);
    return [500, { detail: { message: "Unexpected model call" } }];
  });
  try {
    const dialogs = [];
    let start = false;
    page.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      // Bulk's own input check also notices the missing picture: run past it to reach the spend question.
      return start || dialog.message().startsWith("Bulk input checks found") ? dialog.accept() : dialog.dismiss();
    });
    const runs = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/workbench/bulk")) runs.push(request.url());
    });

    await page.goto(`${app.base}/workbench#build`);
    await buildQuestions(page, { damage: { type: "box", instructions: "Where is the damage in `photo`?" } });
    const torn = { customer_note: "The Harbor House Blend bag arrived torn.", _image: "torn-bag" };
    const crushed = { customer_note: "The Pier Roast box was crushed in transit." };
    const box = page.locator("#bulk-rows").getByRole("textbox");
    const line = previewBy(page, "#bulk-run");
    // With a picture on every row the preview includes an allowance per picture.
    await box.fill(jsonRows([torn, { ...crushed, _image: "crushed-box" }]));
    await expect(line).toHaveText(/^2 calls · ≤ \$0\.0\d+ · fits the \$2\.00 left in this session's budget$/);

    const failed = page.waitForResponse(
      (response) => response.url().endsWith("/api/workbench/estimate") && response.status() === 400,
    );
    await box.fill(jsonRows([torn, crushed]));
    await failed;
    await expect(line).toHaveText("");
    await expect(line).toHaveAttribute(
      "title",
      "No spend preview: Box questions need a picture on every row: row 2 has no _image. Add pictures, or remove the Box questions.",
    );

    const asked =
      /^The spend preview failed \(Box questions need a picture on every row: row 2 has no _image\. .*\), so this run's cost and the budget left are unknown\. Start it anyway\? Cancel to retry the preview\.$/;
    const run = page.locator("#bulk-run");
    await run.click();
    await expect.poll(() => dialogs.length).toBe(2);
    expect(dialogs[1]).toMatch(asked);
    await expect(run).toBeEnabled();
    expect(runs).toEqual([]); // declined: nothing was sent

    start = true;
    await run.click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Box questions need a picture on every row: row 2 has no _image" }),
    ).toBeVisible();
    expect(dialogs).toHaveLength(4);
    expect(dialogs[3]).toMatch(asked);
    expect(runs).toHaveLength(1); // accepted: the run was sent, and the server refused it for the same reason
    expect(calls).toEqual([]);
  } finally {
    await app.close();
  }
});

// Ten labeled Harbor Coffee Co. messages. Each variant is wrong only where it is unsure and the other is right, so a
// cascade can beat both. Noul answers are probabilities of yes; the confidence gate is |2p - 1|.
//   A alone: wrong on rows 1-4 (confidence 0.10, 0.30, 0.30, 0.50), right on 5-10 (0.70, 0.70, 0.80, 0.90, 0.90, 0.90).
//   B alone: wrong on rows 5-7 (confidence 0.10, 0.20, 0.20), right on the rest (0.60 to 0.90).
const MESSAGES = [
  // [text, urgent?, A's answer, B's answer]
  ["The espresso machine at our cafe is leaking and we open in an hour.", true, 0.45, 0.95],
  ["Thanks for the quick delivery of the Pier Roast.", false, 0.65, 0.1],
  ["Our wholesale order for tomorrow's event has not shipped.", true, 0.35, 0.9],
  ["Do you plan to bring back the Lighthouse Decaf next year?", false, 0.75, 0.15],
  ["I was charged twice and my card is now over its limit.", true, 0.85, 0.45],
  ["Could you add oat milk recipes to the newsletter?", false, 0.15, 0.6],
  ["The grinder you sent sparks when I plug it in.", true, 0.9, 0.4],
  ["What is the roast date on the Harbor House Blend?", false, 0.05, 0.2],
  ["My subscription renews today and I need to change the address first.", true, 0.95, 0.85],
  ["I enjoyed the tasting notes on the Dockside Dark.", false, 0.05, 0.1],
];
const UNLABELED = "Is the Harbor Coffee Co. gift card available by email?";
const URGENT = {
  A: { urgent: { type: "noul", instructions: "Does `text` need a reply today?" } },
  B: { urgent: { type: "noul", instructions: "Would waiting until tomorrow to answer `text` cause harm?" } },
};

test("a cascade reads accuracy, escalated rows and cost from the answers in both directions", async ({ page }) => {
  const calls = [];
  // A's calls bill 1,000 input tokens and B's 3,000. Jev 1.14 costs $0.042 per million input tokens, so 1,000 rows
  // cost $0.0420 on A alone and $0.1260 on B alone.
  const app = await startBrowserApp(({ state, questions }) => {
    const b = questions.urgent.instructions === URGENT.B.urgent.instructions;
    calls.push(`${b ? "B" : "A"} ${state.text}`);
    const message = MESSAGES.find(([text]) => text === state.text);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { urgent: { type: "noul", noul: message ? message[b ? 3 : 2] : 0.1 } },
        usage: { input_tokens: b ? 3000 : 1000, output_tokens: 1 },
      },
    ];
  });
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${app.base}/workbench#compare`);
    await page.getByLabel("Variant A questions as JSON").fill(JSON.stringify(URGENT.A));
    await page.getByLabel("Variant B questions as JSON").fill(JSON.stringify(URGENT.B));
    await page
      .getByLabel("Rows, shared with the Bulk tab")
      .fill(jsonRows([...MESSAGES.map(([text, urgent]) => ({ text, _expect: { urgent } })), { text: UNLABELED }]));
    await page.locator("#cmp-run").click();

    const cascade = page.locator("#cascade");
    // Scores use the labeled rows both variants answered: ten of the eleven.
    await expect(cascade.getByRole("heading")).toHaveText(
      "Cascade: ask one variant first, and the other only when it is unsure · 10 labeled rows",
    );
    expect(calls).toHaveLength(22);
    const order = cascade.getByRole("combobox", { name: "Variant the cascade asks first" });
    await expect(order.getByRole("option")).toHaveText(["A first, then B", "B first, then A"]);
    const slider = cascade.getByRole("slider");
    const table = cascade.locator("#cas-table");
    const time = /^\d+ ms$/;
    // One body row: [name, accuracy, rows sent to the second variant, cost per 1,000 rows]; latency is measured.
    const expectRows = async (...rows) => {
      for (const [i, row] of rows.entries())
        await expect(table.locator("tbody tr").nth(i).locator("th, td")).toHaveText([...row, time]);
      await expect(table.locator("tbody tr")).toHaveCount(rows.length);
    };
    const expectHeader = (second) =>
      expect(table.getByRole("columnheader")).toHaveText([
        "",
        "accuracy",
        `rows sent to ${second}`,
        "cost per 1,000 rows",
        "mean latency",
      ]);
    const latency = async (i) =>
      Number.parseInt(await table.locator("tbody tr").nth(i).locator("td").last().textContent(), 10);
    const source = (first, second, threshold) =>
      [
        `# questions_${first} and questions_${second} are variant ${first.toUpperCase()}'s and ${second.toUpperCase()}'s questions; Build's Export writes them as Python.`,
        `first = client.system_one(state, questions_${first}, model="jev-1.14.0")`,
        'p = first.nouls["urgent"].noul',
        `if abs(2 * p - 1) + 1e-9 >= ${threshold}:  # the report's tolerance for float rounding`,
        "    result = first",
        "else:",
        `    result = client.system_one(state, questions_${second}, model="jev-1.14.0")`,
        "",
      ].join("\n");
    const chart = (first, second, alone, at) =>
      cascade.getByRole("img", {
        name: `Cascade accuracy against the share of rows sent to ${second}. ${first} alone ${alone[0]}, ${second} alone ${alone[1]}. ${at}`,
      });
    const aAlone = (sent) => ["A alone", "60.0% (6/10)", sent, "$0.0420"];
    const bAlone = (sent) => ["B alone", "70.0% (7/10)", sent, "$0.1260"];

    await test.step("A first, then B", async () => {
      await expect(order).toHaveValue("A");
      // It opens on the lowest threshold that matches B: only row 1 (A's confidence 0.10) goes to B, which is right.
      await expect(slider).toHaveValue("0.11");
      await expect(cascade.getByText("Keep A's answer when its confidence ≥ 0.11")).toBeVisible();
      await expectHeader("B");
      await expectRows(aAlone("none"), ["Cascade at ≥ 0.11", "70.0% (7/10)", "1 · 10%", "$0.0546"], bAlone("all"));
      await expect(
        cascade.getByText(
          "Asking B on the 1 of 10 rows (10%) where A is least sure matches B's accuracy, 70.0%, for 43% of what B alone costs. " +
            "At ≥ 0.51 the cascade is right more often than either variant alone: 100.0%, asking B on 4 of 10 rows (40%).",
        ),
      ).toBeVisible();

      // One step lower nothing is escalated, so 0.11 is the lowest threshold that matches.
      await slider.fill("0.1");
      await expectRows(aAlone("none"), ["Cascade at ≥ 0.10", "60.0% (6/10)", "0 · 0%", "$0.0420"], bAlone("all"));
      // By hand at 0.75: rows 1-6 go to B, which is wrong on rows 5 and 6; A is right on rows 7-10.
      await slider.fill("0.75");
      await expectRows(aAlone("none"), ["Cascade at ≥ 0.75", "80.0% (8/10)", "6 · 60%", "$0.1176"], bAlone("all"));
      // At 1.00 every row goes to B after A: B's accuracy, both calls' cost and both calls' latency.
      await slider.fill("1");
      await expectRows(aAlone("none"), ["Cascade at ≥ 1.00", "70.0% (7/10)", "10 · 100%", "$0.1680"], bAlone("all"));
      expect(Math.abs((await latency(1)) - (await latency(0)) - (await latency(2)))).toBeLessThanOrEqual(1);

      await cascade.getByRole("button", { name: "Match B → ≥ 0.11, asks B on 10%", exact: true }).click();
      await expect(slider).toHaveValue("0.11");
      await expectRows(aAlone("none"), ["Cascade at ≥ 0.11", "70.0% (7/10)", "1 · 10%", "$0.0546"], bAlone("all"));
      // The most accurate threshold sends A's four wrong rows to B and beats both variants.
      await cascade.getByRole("button", { name: "Most accurate, 100.0% → ≥ 0.51, asks B on 40%", exact: true }).click();
      await expect(slider).toHaveValue("0.51");
      await expectRows(aAlone("none"), ["Cascade at ≥ 0.51", "100.0% (10/10)", "4 · 40%", "$0.0924"], bAlone("all"));
      await expect(chart("A", "B", ["60%", "70%"], "At ≥ 0.51: 40% sent, 100% accurate.")).toBeVisible();
      expect(await cascade.locator("#cas-code").textContent()).toBe(source("a", "b", "0.51"));
    });

    await test.step("B first, then A", async () => {
      await order.selectOption({ label: "B first, then A" });
      // B alone already matches A, so it opens on the most accurate threshold: B's three wrong rows go to A.
      await expect(slider).toHaveValue("0.21");
      await expect(cascade.getByText("Keep B's answer when its confidence ≥ 0.21")).toBeVisible();
      await expectHeader("A");
      await expectRows(bAlone("none"), ["Cascade at ≥ 0.21", "100.0% (10/10)", "3 · 30%", "$0.1386"], aAlone("all"));
      await expect(
        cascade.getByText(
          "B alone is already at least as accurate as A on these rows (70.0% against 60.0%). " +
            "At ≥ 0.21 the cascade is right more often than either variant alone: 100.0%, asking A on 3 of 10 rows (30%).",
        ),
      ).toBeVisible();
      await expect(cascade.getByRole("button", { name: "B alone already matches A", exact: true })).toBeDisabled();

      // By hand at 0.75: rows 4-9 go to A, which is wrong only on row 4; B is right on rows 1-3 and 10.
      await slider.fill("0.75");
      await expectRows(bAlone("none"), ["Cascade at ≥ 0.75", "90.0% (9/10)", "6 · 60%", "$0.1512"], aAlone("all"));
      await cascade.getByRole("button", { name: "Most accurate, 100.0% → ≥ 0.21, asks A on 30%", exact: true }).click();
      await expect(slider).toHaveValue("0.21");
      await expectRows(bAlone("none"), ["Cascade at ≥ 0.21", "100.0% (10/10)", "3 · 30%", "$0.1386"], aAlone("all"));
      await expect(chart("B", "A", ["70%", "60%"], "At ≥ 0.21: 30% sent, 100% accurate.")).toBeVisible();
      expect(await cascade.locator("#cas-code").textContent()).toBe(source("b", "a", "0.21"));
    });

    await expect(cascade.getByText(/^Moving the threshold makes no calls\./)).toBeVisible();
    expect(calls).toHaveLength(22); // every threshold and both directions were read from the first run's answers
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});
