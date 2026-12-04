import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { startBrowserApp } from "./app.mjs";

// The worked example in docs/workbench.md ("Run a saved check in your CI"). The numbers asserted here are the ones
// the guide states, so change them together.
const CHECK_FIELDS = [
  "answered",
  "answered_by",
  "automated",
  "id",
  "invalid_labels",
  "labeled",
  "model",
  "rows",
  "skipped",
  "status",
  "targets",
  "tuned_on",
  "unreported_model_rows",
];
const calls = [];
let app;
let probabilities = new Map();

function run(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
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

const python = (args, input) => run("uv", ["run", "--offline", "--locked", "python", ...args], input);
const checkId = "refund-requests";
const checkScript = (...flags) => python(["tests/browser/run_check.py", app.workbenchDir, checkId, ...flags]);

test.beforeAll(async () => {
  app = await startBrowserApp((request) => {
    calls.push(request);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { refund: { type: "noul", noul: probabilities.get(request.state.text) } },
        usage: { input_tokens: 100, output_tokens: 6 },
      },
    ];
  });
});

test.afterAll(async () => {
  await app?.close();
});

test("Synthetic .example rows become a gate and a passing CI check", async ({ page, request }, testInfo) => {
  const text = await readFile(new URL("../../data/samples/refund-requests.jsonl", import.meta.url), "utf8");
  const rows = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(rows).toHaveLength(4);
  // The model is sure about three rows. It is unsure about the last one, which the 0.6 gate holds for review.
  probabilities = new Map(rows.map((row, index) => [row.text, [0.98, 0.98, 0.05, 0.6][index]]));

  await page.goto(`${app.base}/workbench`);
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const post = (path, data) => request.post(`${app.base}${path}`, { headers: { "X-Jev-Token": token }, data });
  await expect(
    await post("/api/workbench/datasets", {
      name: "Refund requests",
      rows,
      questions: { refund: { type: "noul", instructions: "Does the customer ask for their money back?" } },
    }),
  ).toBeOK();
  const saved = await post("/api/workbench/checks", {
    id: checkId,
    check: {
      gates: { refund: 0.6 },
      signal: "confidence",
      bound: "estimate",
      model: "jev-1.14.0",
      tuned_on: "jev-1.14.0",
      min_accuracy: 0.75,
      min_coverage: 0.5,
    },
  });
  await expect(saved).toBeOK();
  expect(calls).toHaveLength(0);

  await test.step("The exported gate routes the rows", async () => {
    const exported = await post("/api/workbench/gate/export", { dataset: checkId });
    await expect(exported).toBeOK();
    const gatePath = testInfo.outputPath("gate.py");
    await writeFile(gatePath, (await exported.json()).python);
    const result = await python([gatePath], text);
    expect(result.code, result.stderr).toBe(0);
    const routes = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).route);
    expect(routes).toEqual(["auto", "auto", "auto", "review"]);
    expect(calls).toHaveLength(4);
  });

  await test.step("--estimate previews the calls and makes none", async () => {
    const before = calls.length;
    const result = await checkScript("--estimate");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(result.stdout).toContain("refund-requests  check: 4 calls, at most $0.000021");
    expect(result.stdout).toContain("dataset rows         4 calls to jev-1.14.0, at most $0.000021");
    expect(result.stdout).toContain("Total: 4 calls, at most $0.000021, an upper bound");
    expect(result.stdout).toMatch(/fits the \$2\.00 budget of one run/);
    expect(result.stdout).toContain("No model calls were made.");
    expect(calls).toHaveLength(before);
  });

  const forbidden = [
    ...rows.flatMap((row) => [row.text, row.customer]),
    "customers.example",
    "_expect",
    '"refund":',
    '"refund": ',
  ];
  const assertNoRowData = (output) => {
    for (const value of forbidden) expect(output).not.toContain(value);
  };

  await test.step("--format json prints one summary and exits 0", async () => {
    const before = calls.length;
    const result = await checkScript("--format", "json");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    assertNoRowData(result.stdout + result.stderr);
    const summary = JSON.parse(result.stdout);
    expect(Object.keys(summary).sort()).toEqual(["checks", "not_run", "passed", "status", "total", "usage"]);
    expect(summary).toMatchObject({ status: "pass", total: 1, passed: 1, not_run: [] });
    expect(Object.keys(summary.usage).sort()).toEqual(["input_tokens", "live_calls", "spent_usd"]);
    expect(summary.usage).toMatchObject({ live_calls: 4, input_tokens: 400 });
    expect(summary.usage.spent_usd).toBeCloseTo(1.68e-5, 10);
    expect(summary.checks).toHaveLength(1);
    const [check] = summary.checks;
    expect(Object.keys(check).sort()).toEqual(CHECK_FIELDS);
    expect(check).toMatchObject({
      id: checkId,
      status: "pass",
      rows: 4,
      answered: 4,
      skipped: 0,
      labeled: 4,
      automated: 3,
      unreported_model_rows: 0,
      invalid_labels: 0,
      model: "jev-1.14.0",
      answered_by: ["jev-1.14.0"],
      tuned_on: "jev-1.14.0",
      targets: {
        accuracy: { ok: true, value: 1, target: 0.75, bound: "estimate" },
        coverage: { ok: true, value: 0.75, target: 0.5 },
      },
    });
    expect(Object.keys(check.targets).sort()).toEqual(["accuracy", "coverage"]);
    expect(Object.keys(check.targets.accuracy).sort()).toEqual(["bound", "ok", "target", "value"]);
    expect(Object.keys(check.targets.coverage).sort()).toEqual(["ok", "target", "value"]);
    expect(calls.length - before).toBe(4);
  });

  await test.step("--format github prints workflow annotations and exits 0", async () => {
    const before = calls.length;
    const result = await checkScript("--format", "github");
    expect(result.code, result.stderr || result.stdout).toBe(0);
    assertNoRowData(result.stdout + result.stderr);
    expect(result.stdout.trim().split("\n")).toEqual([
      "::notice title=Jev Workbench check::refund-requests: PASS · accuracy 100.0%25 (target 75.0%25) · " +
        "coverage 75.0%25 (target 50.0%25) · asked jev-1.14.0 · reported jev-1.14.0 · tuned on jev-1.14.0",
      "::notice title=Jev Workbench check::1 of 1 checks passed",
    ]);
    expect(calls.length - before).toBe(4);
  });

  await test.step("A missed target fails the job with exit 1", async () => {
    probabilities.set(rows[1].text, 0.6); // a second held row leaves 50% automated, under the raised 75% target
    const raised = await post("/api/workbench/checks", {
      id: checkId,
      check: {
        gates: { refund: 0.6 },
        model: "jev-1.14.0",
        tuned_on: "jev-1.14.0",
        min_accuracy: 0.75,
        min_coverage: 0.75,
      },
    });
    await expect(raised).toBeOK();
    const result = await checkScript("--format", "github");
    expect(result.code, result.stderr || result.stdout).toBe(1);
    expect(result.stdout.split("\n")[0]).toMatch(/^::error title=Jev Workbench check::refund-requests: FAIL · /);
    expect(result.stdout).toContain("coverage 50.0%25 (target 75.0%25)");
    expect(result.stdout).toContain("::error title=Jev Workbench check::0 of 1 checks passed");
    assertNoRowData(result.stdout + result.stderr);
  });
});
