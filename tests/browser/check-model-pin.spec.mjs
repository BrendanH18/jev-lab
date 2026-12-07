import { expect, test } from "@playwright/test";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Keep a gate as a check" → "Pin the model version": a Bulk run that asked an alias offers to pin
// the check and the exported gate to the version that answered, and a later run on another version says so.

const ID = "harbor-refunds";
const TICKETS = [
  ["Please refund my Harbor Coffee subscription charge", true],
  ["Refund the bag of Harbor house blend that arrived torn", true],
  ["When does the Harbor Coffee cafe on Pier Street open?", false],
  ["Update the delivery address on my order to 12 Dock Lane", false],
];
const wants = new Map(TICKETS);
const asked = [];
let latest = "jev-1.13.0"; // the version jev-latest points at in the stub; TypeSafe ships jev-1.14.0 later on
let app;

function listChecks() {
  return new Promise((resolve, reject) => {
    const args = ["run", "--offline", "--locked", "python", "tests/browser/run_check.py", app.workbenchDir, "--list"];
    execFile("uv", args, { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

test.beforeAll(async () => {
  app = await startBrowserApp(
    ({ model, state }) => {
      asked.push(model);
      return [
        200,
        {
          model: model === "jev-latest" ? latest : model, // each response names the version that answered it
          answers: { wants_refund: { type: "noul", noul: wants.get(state.text) ? 0.95 : 0.05 } },
          usage: { input_tokens: 100, output_tokens: 1 },
        },
      ];
    },
    { models: ["jev-latest", "jev-1.14.0"] },
  );
});

test.afterAll(async () => {
  await app?.close();
});

test("a check tuned on an alias is pinned to the answering version, and other versions are reported", async ({
  page,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return dialog.accept();
  });
  const savedDataset = async () =>
    JSON.parse(await readFile(path.join(app.workbenchDir, "datasets", `${ID}.json`), "utf8"));

  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page
    .getByRole("textbox", { name: "Questions as JSON" })
    .fill(JSON.stringify({ wants_refund: { type: "noul", instructions: "Does `text` ask for a refund?" } }));
  await page.getByRole("button", { name: "Apply", exact: true }).click();

  await test.step("Ask the jev-latest alias for this server run", async () => {
    await page.locator("#key-pill").click();
    await page.getByRole("combobox", { name: "Model", exact: true }).selectOption("jev-latest");
    await expect(page.locator("#key-pill")).toContainText("jev-latest");
    await page.keyboard.press("Escape");
  });

  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const rows = page.locator("#bulk-rows").getByRole("textbox");
  await rows.fill(
    TICKETS.map(([text, refund]) => JSON.stringify({ text, _expect: { wants_refund: refund } })).join("\n"),
  );
  await page.getByRole("textbox", { name: "Dataset name" }).fill("Harbor refunds");
  await page.getByRole("button", { name: "Save rows and labels" }).click();
  const dataset = page.locator(`[data-dataset-id="${ID}"]`);
  await expect(dataset).toBeVisible();
  await page.locator("#bulk-run").click();
  await expect.poll(() => asked.length).toBe(4);
  expect(asked).toEqual(Array(4).fill("jev-latest"));

  const policy = page.locator("#policy");
  const pin = policy.getByRole("checkbox", { name: "Pin the check and the exported gate to jev-1.13.0", exact: true });
  const saveCheck = (name) =>
    Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/workbench/checks") && res.ok()),
      policy.getByRole("button", { name, exact: true }).click(),
    ]);
  const expectExportedModel = async (model) => {
    const [exported] = await Promise.all([
      page.waitForRequest("**/api/workbench/gate/export"),
      policy.getByRole("button", { name: "Export as a module", exact: true }).click(),
    ]);
    expect(exported.postDataJSON().model).toBe(model);
    await expect(page.locator("#gate-code")).toContainText(`MODEL = '${model}'`);
  };

  await test.step("Policy offers the answering version, checked, and the check and the export ask it", async () => {
    await expect(pin).toBeChecked();
    await expect(policy.getByText("This run asked jev-latest, an alias, and jev-1.13.0 answered it.")).toBeVisible();
    await expect(policy.getByText(/Keeps these thresholds with “Harbor refunds”, asking jev-1\.13\.0,/)).toBeVisible();
    await saveCheck(`Save check to ${ID}`);
    const saved = await savedDataset();
    expect(saved.check).toEqual({
      gates: { wants_refund: expect.any(Number) },
      signal: "confidence",
      bound: "estimate",
      model: "jev-1.13.0",
      tuned_on: "jev-1.13.0",
      min_accuracy: 0.99,
      min_coverage: 0.95,
      saved_at: expect.any(String),
    });
    // A check holds targets, never answers: the saved rows are the inputs and labels as they were.
    expect(saved.rows).toEqual(TICKETS.map(([text, refund]) => ({ text, _expect: { wants_refund: refund } })));
    await expectExportedModel("jev-1.13.0");
    await expect(dataset.getByText(/· asks jev-1\.13\.0$/)).toBeVisible();
  });

  await test.step("A pinned run reports no move; a version typed beside Run check is reported", async () => {
    const before = asked.length;
    await dataset.getByRole("button", { name: "Run check · 4 calls", exact: true }).click();
    const report = dataset.locator(".check-report");
    await expect(report.getByText("4 rows · asked jev-1.13.0, reported jev-1.13.0")).toBeVisible();
    await expect(report.getByText("Passed", { exact: true })).toBeVisible();
    await expect(report.getByText(/tuned on answers from/)).toHaveCount(0);
    expect(asked.slice(before)).toEqual(Array(4).fill("jev-1.13.0"));

    await dataset.getByRole("combobox", { name: `Model to ask for the ${ID} check`, exact: true }).fill("jev-1.14.0");
    await dataset.getByRole("button", { name: "Run check · 4 calls", exact: true }).click();
    await expect(report.getByText("4 rows · asked jev-1.14.0, reported jev-1.14.0")).toBeVisible();
    await expect(
      report.getByText("Answered by jev-1.14.0, but these thresholds were tuned on answers from jev-1.13.0."),
    ).toBeVisible();
    await expect(report.getByText("Passed", { exact: true })).toBeVisible(); // the notes never change a pass
  });

  await test.step("Unchecked, the check keeps the alias and still records the version it was tuned on", async () => {
    await pin.uncheck();
    await saveCheck("Replace the saved check");
    expect(dialogs).toContain(`Replace the check saved with “${ID}”?`);
    const { check } = await savedDataset();
    expect(check).toMatchObject({ model: "jev-latest", tuned_on: "jev-1.13.0" });
    await expectExportedModel("jev-latest");
    await expect(dataset.getByText(/· asks jev-latest · tuned on jev-1\.13\.0$/)).toBeVisible();
  });

  const moved =
    "jev-latest now points to jev-1.14.0, but these thresholds were tuned on answers from jev-1.13.0. " +
    "Run the check to see whether the gate still holds on jev-1.14.0.";
  await test.step("The alias has moved: the dataset, --list and the next run say so", async () => {
    await expect(dataset.getByText(moved)).toBeVisible();
    const listed = await listChecks();
    expect(listed.code, listed.stderr).toBe(0);
    expect(listed.stdout).toContain(`${ID}  (4 rows, 4 labeled)  model jev-latest  tuned on jev-1.13.0`);
    expect(listed.stdout).toContain(`  note: ${moved}`);

    latest = "jev-1.14.0";
    const before = asked.length;
    await dataset.getByRole("button", { name: "Run check · 4 calls", exact: true }).click();
    const report = dataset.locator(".check-report");
    await expect(report.getByText("4 rows · asked jev-latest, reported jev-1.14.0")).toBeVisible();
    await expect(
      report.getByText("Answered by jev-1.14.0, but these thresholds were tuned on answers from jev-1.13.0."),
    ).toBeVisible();
    await expect(report.getByText("Passed", { exact: true })).toBeVisible();
    expect(asked.slice(before)).toEqual(Array(4).fill("jev-latest"));
  });

  await test.step("Saving the dataset again with another labeled row keeps the check", async () => {
    await rows.fill(
      `${await rows.inputValue()}\n${JSON.stringify({ text: "Refund my Harbor Coffee gift card", _expect: { wants_refund: true } })}`,
    );
    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/workbench/datasets") && res.request().method() === "POST"),
      page.getByRole("button", { name: "Save rows and labels" }).click(),
    ]);
    const saved = await savedDataset();
    expect(saved.rows).toHaveLength(5);
    expect(saved.check).toMatchObject({ model: "jev-latest", tuned_on: "jev-1.13.0" });
    await expect(dataset.getByRole("button", { name: "Run check · 5 calls", exact: true })).toBeVisible();
  });
  expect(errors).toEqual([]);
});
