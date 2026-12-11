import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Check answers against each other". Sixteen synthetic Harbor Coffee Co. messages and the guide's
// own three rules; the stub states every answer. Each expected number is counted by hand from the table below and the
// guide's definitions, independently of jev/rules.py, jev/policy.py and jev/gate.py.
const QUESTIONS = {
  wants_refund: { type: "noul", instructions: "Does the customer in `text` ask for money back?" },
  department: {
    type: "choice",
    instructions: "Which Harbor Coffee Co. team should answer `text`?",
    criteria: {
      billing: "Charges, refunds, invoices and gift cards",
      shipping: "Delivery, tracking and addresses",
      none: "No team needs to act",
    },
  },
  is_urgent: { type: "noul", instructions: "Does `text` need an answer today?" },
  frustration: {
    type: "score",
    instructions: "How frustrated does the customer in `text` sound?",
    criteria: ["Calm", "Annoyed", "Angry", "Furious"],
  },
};
const R1 = "if wants_refund = yes then department in billing, shipping";
const R2 = "if department = none then is_urgent = no";
const R3 = "if frustration >= 2 then is_urgent = yes";
const COMMENT = "# refunds go to the teams that handle money";
const RULES = [COMMENT, R1, R2, R3].join("\n"); // the guide's example, so the rules sit on lines 2 to 4

// [text, wants_refund, department, is_urgent, frustration level (null: the response has no frustration answer),
//  labels for wants_refund, department and is_urgent (null: unlabeled)]. Frustration is never labeled. Every answer
// is confident (0.90) except row 6's department (0.40), so only the rules can hold the other rows.
const yes = true;
const no = false;
const RAW = [
  /* 1 */ ["Refund the duplicate charge on order 2101", yes, "billing", no, 0, [yes, "billing", no]],
  /* 2 */ ["I was billed twice for my beans, please refund one", yes, "billing", no, 0, [yes, "billing", no]],
  /* 3 */ ["Please refund the gift card I bought by mistake", yes, "billing", no, 0, [yes, "billing", no]],
  /* 4 */ ["Refund my cancelled subscription box", yes, "billing", no, 0, [yes, "billing", no]],
  /* 5 */ ["My parcel never came and I need my money back today", yes, "shipping", yes, 2, [yes, "shipping", yes]],
  // Keeps every rule, with a wrong department the model is unsure of.
  /* 6 */ ["Refund the delivery fee, the box came a week late", yes, "shipping", no, 1, [yes, "billing", no]],
  // Break rule 1: a refund request for the team that handles nothing. Rows 7 to 9 have a wrong answer.
  /* 7 */ ["I want my money back for the grinder I never ordered", yes, "none", no, 0, [yes, "billing", no]],
  /* 8 */ ["Do you refund opened bags? Just curious", yes, "none", no, 1, [no, "none", no]],
  // Breaks rule 2 as well: no team, yet urgent.
  /* 9 */ ["Third time asking: refund the parcel you lost, today", yes, "none", yes, 3, [yes, "shipping", yes]],
  /* 10 */ ["Thanks, the new blend is lovely", no, "none", no, 0, [no, "none", no]],
  // Breaks rule 2 with a wrong is_urgent.
  /* 11 */ ["Do you sell decaf in larger bags?", no, "none", yes, 1, [no, "none", no]],
  // Breaks rule 3: angry, yet not urgent.
  /* 12 */ ["This is ridiculous, my invoice is wrong again", no, "billing", no, 2, [no, "billing", yes]],
  /* 13 */ ["Where is my order?! It was due last week", no, "shipping", yes, 3, [no, "shipping", yes]],
  // No frustration answer: rule 3 cannot be checked.
  /* 14 */ ["Change my delivery address before tonight's dispatch", no, "shipping", yes, null, [no, "shipping", yes]],
  // The answers are right and the labels agree: here the rule is wrong, not the answers.
  /* 15 */ ["Refund the tip I left in the charity jar", yes, "none", no, 0, [yes, "none", no]],
  // Unlabeled, and still breaks rule 1.
  /* 16 */ ["Can I get my money back for the stale beans?", yes, "none", no, 0, null],
];
const noul = (answer) => ({ type: "noul", noul: answer ? 0.95 : 0.05 }); // confidence |2p - 1| = 0.90
const ROWS = RAW.map(([text, refund, department, urgent, level, labels], i) => {
  const unsure = i === 5;
  const others = Object.keys(QUESTIONS.department.criteria).filter((option) => option !== department);
  const answers = {
    wants_refund: noul(refund),
    department: {
      type: "choice",
      choice: department,
      probabilities: unsure
        ? { [department]: 0.6, [others[0]]: 0.3, [others[1]]: 0.1 }
        : { [department]: 0.9, [others[0]]: 0.05, [others[1]]: 0.05 },
      confidence: unsure ? 0.4 : 0.9,
    },
    is_urgent: noul(urgent),
  };
  if (level !== null) {
    answers.frustration = {
      type: "score",
      score: level,
      legend: Object.fromEntries(QUESTIONS.frustration.criteria.entries()),
      probabilities: Object.fromEntries([0, 1, 2, 3].map((l) => [l, l === level ? 0.85 : 0.05])),
      confidence: 0.9,
    };
  }
  const input = { text, channel: i % 2 ? "chat" : "email" };
  const expected = labels && { wants_refund: labels[0], department: labels[1], is_urgent: labels[2] };
  return { n: i + 1, input, line: JSON.stringify(expected ? { ...input, _expect: expected } : input), answers };
});
const BY_N = new Map(ROWS.map((r) => [r.n, r]));

const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
// The 95% Wilson interval as the panel shows it, "65%–100%".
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
const withCI = (correct, n, digits = 1) => `${pct(correct / n, digits)} ${wilson(correct, n)}`;

const calls = [];
let app;

function python(args, input) {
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
        timeout: 30_000,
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
  const byText = new Map(ROWS.map((r) => [r.input.text, r.answers]));
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: byText.get(request.state.text),
        usage: { input_tokens: 100, output_tokens: 4 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Rules check a Bulk run's answers against each other, hold rows in Policy, and travel with the gate and the dataset", async ({
  page,
}, testInfo) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const rowsText = ROWS.map((r) => r.line).join("\n");
  await page.locator("#bulk-rows").getByRole("textbox").fill(rowsText);
  await page.locator("#bulk-run").click();
  await expect.poll(() => calls.length).toBe(ROWS.length);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();

  const rules = page.locator("#rules-panel");
  const policy = page.locator("#policy");
  const box = rules.getByRole("textbox", { name: "Rules, one per line" });
  const checkRules = rules.getByRole("button", { name: "Check rules", exact: true });
  const checkAgain = rules.getByRole("button", { name: "Check again", exact: true }); // nothing edited since the check
  const hold = rules.getByRole("checkbox", { name: "Policy sends rows that break a rule to review" });
  const edited = rules.getByText("Edited since the last check. Check rules to apply them.", { exact: true });
  const ruleRows = rules
    .getByRole("table")
    .filter({ has: page.getByRole("columnheader", { name: "applies to", exact: true }) })
    .locator("tbody tr");
  const stat = (label) =>
    policy
      .locator("#pol-out .stat")
      .filter({ hasText: new RegExp(`^${label}`) })
      .locator("b");
  const tunes = policy
    .locator("#pol-tunes")
    .getByRole("button")
    .filter({ hasNotText: /^Lowest cost/ });
  const mistakes = policy.locator("#pol-mistakes").getByRole("heading");
  const SCORED = 15; // rows 1 to 15 are labeled for the three gated questions; row 16 is routed but not scored
  // What Policy shows for a set of automated rows, given how many scored rows a rule holds.
  async function expectPolicy({ automated, right, routed, heldByRule }) {
    await expect(stat("automated")).toHaveText(`${automated} of ${SCORED} · ${pct(automated / SCORED)}`);
    await expect(stat("accuracy when automated")).toHaveText(withCI(right, automated));
    await expect(stat("wrong but automated")).toHaveText(String(automated - right));
    // Rows 6, 7, 8, 9, 11 and 12 have a wrong gated answer, with or without rules.
    await expect(stat("all gated answers right, every row")).toHaveText(withCI(9, SCORED, 0));
    await expect(stat("this run, all rows")).toHaveText(`${routed} of ${ROWS.length} automated`);
    if (heldByRule === null) await expect(stat("held by a rule")).toHaveCount(0);
    else await expect(stat("held by a rule")).toHaveText(`${heldByRule} of ${SCORED}`);
  }
  // Confidence alone: every scored row but 6 clears 0.50, and rows 7, 8, 9, 11 and 12 are wrong.
  const BY_CONFIDENCE = { automated: 14, right: 9, routed: 15, heldByRule: null };
  // The three rules hold rows 7, 8, 9, 11, 12, 14 and 15 (and unscored row 16), leaving 1 to 5, 10 and 13, all right.
  const WITH_RULES = { automated: 7, right: 7, routed: 7, heldByRule: 7 };

  await test.step("Rules sits between Review labels and Policy, and nothing is held before a rule is written", async () => {
    await expect(rules.getByRole("heading", { name: "Rules", exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => {
        const after = (a, b) =>
          !!(
            document.querySelector(a).compareDocumentPosition(document.querySelector(b)) &
            Node.DOCUMENT_POSITION_FOLLOWING
          );
        return [after("#review-panel", "#rules-panel"), after("#rules-panel", "#policy")];
      }),
    ).toEqual([true, true]);
    await expect(
      page.locator("#review-panel").getByRole("heading", { name: "Review labels", exact: true }),
    ).toBeVisible();
    await expect(box).toHaveValue("");
    await expect(checkRules).toBeVisible();
    await expect(hold).toBeChecked(); // the default
    for (const q of ["wants_refund noul", "department choice", "is_urgent noul"])
      await expect(policy.getByRole("checkbox", { name: q, exact: true })).toBeChecked();
    await expect(policy.getByRole("checkbox", { name: "frustration score, no labels", exact: true })).not.toBeChecked();
    await expectPolicy(BY_CONFIDENCE);
    await expect(mistakes).toHaveText("Automated but wrong · 5: your code would act on these with a wrong answer");
    // No thresholds reach a target: the wrong rows are as confident as the right ones.
    await expect(tunes).toHaveText(
      [0.9, 0.95, 0.99].map((target) => `${pct(target)} accurate: not reached on these rows`),
    );
  });

  await test.step("Check rules counts, per rule, the rows it applies to, breaks, and cannot check, and compares wrong answers", async () => {
    await box.fill(RULES);
    await checkRules.click();
    await expect(checkAgain).toBeVisible();
    await expect(
      rules
        .locator(".stat")
        .filter({ hasText: /^rows that break a rule/ })
        .locator("b"),
    ).toHaveText("7 of 16");
    await expect(ruleRows).toHaveCount(3); // the comment is not a rule
    // Rule 1 applies to the eleven rows answered wants_refund = yes (1 to 9, 15, 16); 7, 8, 9, 15 and 16 answer
    // department = none. Of the labeled rows that break it (7, 8, 9, 15), three have a wrong answer; of those that
    // keep it (1 to 6), one (6). Fisher's exact test on [[3, 1], [1, 5]]: of the C(10, 4) = 210 ways to place the
    // four wrong rows, tables no likelier than this one (24) number 24 + 15 + 1, so p = 40 / 210 = 0.190. Row 15's
    // labels are yes and none.
    await expect(ruleRows.nth(0).getByRole("cell")).toHaveText([
      R1,
      "11",
      "5",
      "0",
      "3 of 4 (75%)",
      "1 of 6 (17%)",
      "0.190",
      "1: check the rule",
    ]);
    await expect(ruleRows.nth(0).getByText("1: check the rule")).toHaveAttribute("title", "rows 15");
    // Rule 2 applies to the seven rows answered department = none (7 to 11, 15, 16); 9 and 11 answer is_urgent = yes,
    // both with a wrong answer. Of the labeled rows that keep it (7, 8, 10, 15), row 7 has a wrong department.
    // Fisher's exact test on [[2, 0], [1, 3]]: of C(6, 3) = 20 ways, 4 + 4 are no likelier, so p = 0.400.
    await expect(ruleRows.nth(1).getByRole("cell")).toHaveText([
      R2,
      "7",
      "2",
      "0",
      "2 of 2 (100%)",
      "1 of 4 (25%)",
      "0.400",
      "0",
    ]);
    // Rule 3 applies to the four rows at level 2 or 3 (5, 9, 12, 13); 12 answers is_urgent = no. Row 14 has no
    // frustration answer. Frustration is unlabeled, so there is nothing to compare.
    await expect(ruleRows.nth(2).getByRole("cell")).toHaveText([R3, "4", "1", "1", "—", "—", "—", "0"]);

    // Which rows break a rule, labeled or not, each with the rules it breaks.
    await expect(rules.getByRole("heading", { name: /^Rows that break a rule/ })).toHaveText(
      "Rows that break a rule · 7: at least one answer, or the rule, is wrong",
    );
    const brokenRows = rules
      .getByRole("table")
      .filter({ has: page.getByRole("columnheader", { name: "breaks", exact: true }) })
      .locator("tbody tr");
    const breaks = [
      [7, [R1]],
      [8, [R1]],
      [9, [R1, R2]],
      [11, [R2]],
      [12, [R3]],
      [15, [R1]],
      [16, [R1]],
    ];
    await expect(brokenRows).toHaveCount(breaks.length);
    for (const [i, [n, broken]] of breaks.entries()) {
      const cells = brokenRows.nth(i).getByRole("cell");
      await expect(cells.nth(0)).toHaveText(String(n));
      await expect(cells.nth(1)).toHaveText(JSON.stringify(BY_N.get(n).input));
      await expect(cells.nth(2).locator("div")).toHaveText(broken);
    }
    // The check reads the Bulk answers in code: no model call.
    expect(calls).toHaveLength(ROWS.length);
  });

  await test.step("Policy holds rows that break a rule or cannot be checked, whatever their confidence", async () => {
    // Automation drops from 14 to 7 of the 15 labeled rows, and accuracy rises from 9 of 14 to 7 of 7.
    await expectPolicy(WITH_RULES);
    await expect(mistakes).toHaveCount(0);
    await expect(
      policy.getByText(
        "3 rules from Advanced → Rules send 8 of this run's 16 rows to review whatever their confidence, and Tune, the cost, the check on unseen rows, a saved check, and the exported gate do the same.",
      ),
    ).toBeVisible();
    // Tune uses the same rules: with their rows held, every target is met by the seven rows left.
    await expect(tunes).toHaveText(["Tune for 90%, 95%, 99% → automates 47%"]);

    // Unchecked, confidence decides.
    await hold.uncheck();
    await expectPolicy(BY_CONFIDENCE);
    await expect(mistakes).toHaveText("Automated but wrong · 5: your code would act on these with a wrong answer");
    await expect(tunes).toHaveCount(3);
    await expect(ruleRows).toHaveCount(3); // the report stays
    await hold.check();
    await expectPolicy(WITH_RULES);
    await expect(tunes).toHaveText(["Tune for 90%, 95%, 99% → automates 47%"]);
  });

  await test.step("A rule naming an answer or a question the run does not have is refused, with its line", async () => {
    await box.fill(`${RULES}\nif department = returns then is_urgent = no`);
    await checkRules.click();
    await expect(
      rules.getByText(
        "Rule on line 5: 'department' cannot answer 'returns'; it answers billing, shipping, none Policy keeps the rules accepted before this edit, shown below.",
      ),
    ).toBeVisible();
    await expect(ruleRows).toHaveCount(3);
    await expectPolicy(WITH_RULES);

    await box.fill(`${RULES}\nif priority = high then is_urgent = yes`);
    await checkRules.click();
    await expect(
      rules.getByText(
        "Rule on line 5: 'priority' is not a Choice, Noul, or Score question here Policy keeps the rules accepted before this edit, shown below.",
      ),
    ).toBeVisible();
    await expect(ruleRows).toHaveCount(3);
    await expectPolicy(WITH_RULES);
    // Each refusal is one 400 from the rules route, which the browser logs.
    const refused = "Failed to load resource: the server responded with a status of 400 (Bad Request)";
    expect(errors.splice(0)).toEqual([refused, refused]);
  });

  await test.step("An edit is marked until it is checked, and Policy keeps the checked rules meanwhile", async () => {
    await box.fill([COMMENT, R1, R2].join("\n"));
    await expect(edited).toBeVisible();
    await expect(ruleRows).toHaveCount(3);
    await expectPolicy(WITH_RULES);
    await checkRules.click();
    await expect(edited).toBeHidden();
    await expect(checkAgain).toBeVisible();
    await expect(rules.getByText(/^Rule on line 5/)).toHaveCount(0); // the accepted edit clears the refusal
    await expect(ruleRows).toHaveCount(2);
    // Without rule 3, rows 12 and 14 are automated again, and row 12's is_urgent is wrong.
    await expectPolicy({ automated: 9, right: 8, routed: 9, heldByRule: 5 });

    await box.fill(RULES);
    await expect(edited).toBeVisible();
    await checkRules.click();
    await expect(edited).toBeHidden();
    await expect(ruleRows).toHaveCount(3);
    await expectPolicy(WITH_RULES);
    expect(calls).toHaveLength(ROWS.length);
  });

  const datasetFile = async () => JSON.parse(await readFile(`${app.workbenchDir}/datasets/harbor-rules.json`, "utf8"));
  const dataset = page.locator('[data-dataset-id="harbor-rules"]');
  await test.step("Rules are saved with a dataset, comments included", async () => {
    await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor rules");
    await page.getByRole("button", { name: "Save rows and labels" }).click();
    await expect(dataset.getByText("loaded", { exact: true })).toBeVisible();
    const saved = await datasetFile();
    expect(saved.rules).toBe(RULES);
    expect(saved.rows).toEqual(ROWS.map((r) => JSON.parse(r.line)));
    expect(JSON.stringify(saved)).not.toContain("probabilities"); // never the answers the rules were checked on
  });

  await test.step("Save as a check keeps the rules, and the saved check applies them when it runs", async () => {
    await policy.getByRole("button", { name: "Save check to harbor-rules", exact: true }).click();
    await expect(dataset.getByRole("button", { name: "Run check · 16 calls", exact: true })).toBeVisible();
    // The check keeps the rules themselves; the comment stays with the dataset's rules.
    const saved = await datasetFile();
    expect(saved.check).toMatchObject({
      gates: { wants_refund: 0.5, department: 0.5, is_urgent: 0.5 },
      rules: [R1, R2, R3].join("\n"),
    });
    expect(saved.rules).toBe(RULES);
    const start = calls.length;
    const result = await python(["tests/browser/run_check.py", app.workbenchDir, "harbor-rules", "--format", "json"]);
    expect(result.code, result.stderr || result.stdout).toBe(0);
    // The same seven rows as Policy: without the rules, fourteen would be automated and the accuracy target missed.
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "pass",
      checks: [{ id: "harbor-rules", status: "pass", rows: 16, answered: 16, labeled: SCORED, automated: 7 }],
    });
    expect(calls.slice(start)).toHaveLength(ROWS.length);
  });

  await test.step("The exported gate carries the rules, and decide(state) returns the broken ones and routes to review", async () => {
    await policy.getByRole("button", { name: "Export as a module", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Gate as code · Policy's gate" })).toBeVisible();
    for (const rule of [R1, R2, R3]) await expect(page.locator("#gate-code")).toContainText(rule);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download gate.py", exact: true }).click();
    const gatePath = testInfo.outputPath("gate.py");
    await (await download).saveAs(gatePath);

    const start = calls.length;
    const result = await python([gatePath], `${rowsText}\n`);
    expect(result.code, result.stderr).toBe(0);
    const decisions = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // Row 6 keeps every rule, and its unsure department holds it. Row 14 cannot be checked against rule 3, which
    // is returned as a broken rule would be.
    const held = new Map([
      [7, [R1]],
      [8, [R1]],
      [9, [R1, R2]],
      [11, [R2]],
      [12, [R3]],
      [14, [R3]],
      [15, [R1]],
      [16, [R1]],
    ]);
    expect(decisions.map(({ row, route, held: gates, rules: broken }) => ({ row, route, gates, broken }))).toEqual(
      ROWS.map((r) => ({
        row: r.input,
        route: held.has(r.n) || r.n === 6 ? "review" : "auto",
        gates: r.n === 6 ? ["department"] : [],
        broken: held.get(r.n) || [],
      })),
    );
    // One call per row, with the labels left out.
    expect(calls.slice(start).map(({ state }) => state)).toEqual(ROWS.map((r) => r.input));
  });

  await test.step("Reloaded and reopened, the dataset brings its rules back and Policy applies them", async () => {
    const start = calls.length;
    await page.reload();
    await page.getByRole("tab", { name: "Bulk", exact: true }).click();
    await dataset.getByRole("button", { name: "Load", exact: true }).click();
    await expect(dataset.getByText("loaded", { exact: true })).toBeVisible();
    await page.locator("#bulk-run").click();
    await expect.poll(() => calls.length - start).toBe(ROWS.length);
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    await expect(box).toHaveValue(RULES);
    await expect(hold).toBeChecked();
    await expect(ruleRows.locator("td:first-child")).toHaveText([R1, R2, R3]);
    await expectPolicy(WITH_RULES);
    expect(calls.slice(start)).toHaveLength(ROWS.length);
  });

  expect(errors).toEqual([]);
});
