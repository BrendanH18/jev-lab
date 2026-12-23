import { expect, test } from "@playwright/test";
import { openBulkWith, openMore, startBrowserApp, watchErrors } from "./app.mjs";

test("a dataset copy supports blind agreement and held-out scoring", async ({ page }) => {
  const calls = [];
  const app = await startBrowserApp(({ state }) => {
    calls.push(state);
    return [
      200,
      {
        model: "jev-1.14.0",
        answers: { wants_refund: { type: "noul", noul: state.text.startsWith("Refund") ? 0.9 : 0.1 } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
  try {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("dialog", (dialog) => dialog.accept());
    const inputs = ["Refund the duplicate charge", "Refund the missing bag", "Track the shipment", "Change my address"];
    await page.goto(`${app.base}/workbench#build`);
    await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Questions as JSON" })
      .fill(JSON.stringify({ wants_refund: { type: "noul", instructions: "Does `text` ask for a refund?" } }));
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("tab", { name: "Bulk", exact: true }).click();

    const rows = page.locator("#bulk-rows").getByRole("textbox");
    await rows.fill(
      inputs.map((text) => JSON.stringify({ text, _expect: { wants_refund: text.startsWith("Refund") } })).join("\n"),
    );
    await page.getByRole("textbox", { name: "Dataset name" }).fill("Support labels");
    await page.getByRole("button", { name: "Save rows and labels" }).click();
    const original = page.locator('[data-dataset-id="support-labels"]');
    const download = page.waitForEvent("download");
    await openMore(original.getByText("More dataset actions", { exact: true }));
    await original.getByRole("button", { name: "Download ZIP" }).click();
    await openMore(page.getByText("Import or recover a dataset", { exact: true }));
    await page.getByLabel("Choose dataset bundle").setInputFiles(await (await download).path());
    await page.getByRole("textbox", { name: "Imported dataset name" }).fill("Support labels copy");
    await page.getByRole("button", { name: "Import bundle", exact: true }).click();

    const copy = page.locator('[data-dataset-id="support-labels-copy"]');
    await expect(copy.getByText(/^4 rows · 4 labeled · 1 question/)).toBeVisible();
    await openMore(copy.getByText("More dataset actions", { exact: true }));
    await copy.getByRole("button", { name: "Label agreement", exact: true }).click();
    await copy.getByRole("button", { name: "Draw sample", exact: true }).click();
    await expect(copy.getByText("The questions, as the model reads them")).toBeVisible();
    const secondLabels = copy.getByRole("combobox", { name: /^Second label for wants_refund/ });
    await expect(secondLabels).toHaveCount(4);
    await expect(secondLabels.first()).toHaveValue("");
    await secondLabels.first().selectOption("yes");
    await copy.getByRole("button", { name: "Compare 1 labeled row", exact: true }).click();
    await expect(copy.getByRole("columnheader", { name: "Cohen's kappa" })).toBeVisible();

    await copy.getByRole("button", { name: "Load", exact: true }).click();
    await expect(copy.getByText("loaded", { exact: true })).toBeVisible();
    await copy.getByRole("combobox", { name: "Hold out test rows from support-labels-copy" }).selectOption("0.25");
    await expect(rows).toHaveValue(/"_test"\s*:\s*true/);
    expect(calls).toEqual([]);

    await page.locator("#bulk-run").click();
    await page.getByRole("button", { name: "Score this gate on 2 test rows · look 1" }).click();
    const report = page.getByRole("columnheader", { name: "accuracy on every test row" });
    await expect(report).toBeVisible();
    await expect(copy.getByText(/· 1 look$/)).toBeVisible();
    await page.getByRole("button", { name: "Save check to support-labels-copy" }).click();
    await openMore(copy.getByText("More check actions", { exact: true }));
    await expect(copy.getByRole("button", { name: "Remove check" })).toBeVisible();
    await expect(report).toBeVisible();
    await expect(copy.getByText(/· 1 look$/)).toBeVisible();
    expect(calls.map((state) => state.text).sort()).toEqual(inputs.sort());
    expect(calls.every((state) => Object.keys(state).length === 1)).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test("bundle preview hides held-out labels and a renamed replacement needs a current revision", async ({
  page,
  request,
}) => {
  const calls = [];
  const app = await startBrowserApp((body) => {
    calls.push(body);
    return [500, { detail: { message: "Unexpected model call" } }];
  });
  try {
    await page.goto(`${app.base}/workbench#bulk`);
    const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
    const post = (path, data) =>
      request.post(`${app.base}/api/workbench/datasets${path}`, { data, headers: { "X-Jev-Token": token } });
    const bundle = {
      name: "Source tickets",
      rows: [
        { text: "Tuning ticket", _expect: { department: "visible-tuning-label" } },
        { text: "Held-out ticket", _test: true, _expect: { department: "hidden-test-label" } },
      ],
    };
    const destination = { name: "Destination tickets", rows: ["Saved destination"] };
    await expect(await post("", bundle)).toBeOK();
    await expect(await post("", destination)).toBeOK();
    const exported = await post("/bundle/export", { id: "source-tickets" });
    await expect(exported).toBeOK();
    const { filename, data } = await exported.json();
    await openMore(page.getByText("Import or recover a dataset", { exact: true }));
    await page.getByLabel("Choose dataset bundle").setInputFiles({
      name: filename,
      mimeType: "application/zip",
      buffer: Buffer.from(data, "base64"),
    });

    const summary = page.getByText("Preview dataset contents", { exact: true });
    await summary.click();
    const preview = page.locator("details").filter({ has: summary }).locator("pre");
    await expect(preview).toContainText("visible-tuning-label");
    await expect(preview).toContainText("Held-out ticket");
    await expect(preview).not.toContainText("hidden-test-label");

    await page.getByRole("textbox", { name: "Imported dataset name" }).fill(destination.name);
    const confirmations = [];
    page.on("dialog", async (dialog) => {
      confirmations.push(dialog.message());
      await dialog.accept();
    });
    const importPath = "/api/workbench/datasets/bundle/import";
    await page.route(
      `**${importPath}`,
      async (route) => {
        await expect(await post("", { ...destination, rows: ["Newer saved edit"] })).toBeOK();
        await route.continue();
      },
      { times: 1 },
    );
    const importButton = page.getByRole("button", { name: "Import bundle", exact: true });
    const attempt = () =>
      Promise.all([page.waitForResponse((response) => response.url().endsWith(importPath)), importButton.click()]);
    const [stale] = await attempt();
    expect(stale.status()).toBe(400);
    await expect(page.getByRole("alert").filter({ hasText: "Preview the bundle again" })).toBeVisible();
    await expect(importButton).toBeFocused();
    const id = "destination-tickets";
    const current = await (await post("/load", { id })).json();
    expect(current.dataset.rows).toEqual(["Newer saved edit"]);

    const [retried] = await attempt();
    expect(retried.ok()).toBe(true);
    expect(confirmations).toHaveLength(2);
    expect(confirmations.every((message) => message.includes(`“${id}”`))).toBe(true);
    const imported = await (await post("/load", { id })).json();
    expect(imported.dataset.rows).toEqual(bundle.rows);
    expect(calls).toEqual([]);
  } finally {
    await app.close();
  }
});

function refundApp(calls) {
  return startBrowserApp(({ model }) => {
    calls.push(model);
    return [
      200,
      {
        model,
        answers: { refund: { type: "noul", noul: 0.9 } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
}

async function splitWriter(page, base) {
  await page.goto(`${base}/workbench#bulk`);
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  return async (name, held, notes = "") => {
    const rows = ["order", "bag", "mug", "beans"].map((item, i) => ({
      text: `Refund my ${item}`,
      _expect: { refund: true },
      ...(held.includes(i) ? { _test: true } : {}),
    }));
    const questions = { refund: { type: "noul", instructions: "Does the customer want a refund?" } };
    await expect(
      await page.request.post(`${base}/api/workbench/datasets`, {
        data: { name, notes, rows, questions },
        headers: { "X-Jev-Token": token },
      }),
    ).toBeOK();
  };
}

test("a stale tab cannot lock, score or remove a changed test split", async ({ page }) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    const save = await splitWriter(page, app.base);
    await save("Refunds", []);
    await page.reload();
    page.on("dialog", (dialog) => dialog.accept());
    const stale = async (action, submit) => {
      const pending = page.waitForResponse(`**/api/workbench/datasets/test/${action}`);
      await submit();
      const response = await pending;
      expect(response.status()).toBe(400);
      expect((await response.json()).error).toContain("The saved dataset or check changed");
    };
    const split = page.getByLabel("Hold out test rows from refunds");
    await openMore(page.getByText("More dataset actions", { exact: true }));
    await expect(split).toBeVisible();
    await save("Refunds", [], "Updated elsewhere");
    await stale("lock", () => split.selectOption("0.25"));
    await expect(page.getByRole("alert").filter({ hasText: "Select Load" })).toBeVisible();

    const load = page.getByRole("button", { name: "Load", exact: true });
    await save("Refunds", [0, 1]);
    await load.click();
    const rows = page.locator("#bulk-rows").getByRole("textbox");
    await expect(rows).toHaveValue(/"_test":true/);
    const original = await rows.inputValue();
    await page.locator("#bulk-run").click();
    const score = page.getByRole("button", { name: "Score this gate on 2 test rows · look 1" });
    await expect(score).toBeVisible();
    // A row count alone cannot tell these two splits apart.
    await save("Refunds", [2, 3]);
    await stale("score", () => score.click());
    const remove = page.getByRole("button", { name: "Remove test split" });
    await stale("remove", () => remove.click());
    await expect(rows).toHaveValue(original);

    await load.click();
    await expect(rows).not.toHaveValue(original);
    await expect(page.getByText(/· 0 looks$/)).toBeVisible();
    await remove.click();
    await expect(split).toBeVisible();
    expect(calls).toHaveLength(4);
  } finally {
    await app.close();
  }
});

test("Load discards unsaved table labels before reusing answers for a test score", async ({ page }) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    const save = await splitWriter(page, app.base);
    await save("Refunds", [0, 1]);
    await page.reload();
    const load = page.getByRole("button", { name: "Load", exact: true });
    await load.click();
    await expect(page.getByText("loaded", { exact: true })).toBeVisible();
    await page.locator("#bulk-run").click();
    const label = page.locator("#bulk-table").getByRole("combobox", { name: "Label for row 1" });
    await label.selectOption("no");
    await expect(page.getByText("Unsaved rows or labels", { exact: true })).toBeVisible();

    page.once("dialog", (dialog) => dialog.accept());
    await load.click();
    await expect(label).toHaveValue("yes");
    const [score] = await Promise.all([
      page.waitForResponse("**/api/workbench/datasets/test/score"),
      page.getByRole("button", { name: "Score this gate on 2 test rows · look 1" }).click(),
    ]);
    expect(await score.json()).toMatchObject({ labeled: 2, correct: 2, accuracy: 1 });
    expect(calls).toHaveLength(4);
  } finally {
    await app.close();
  }
});

test("loading a copy right after moving a threshold or price drops the refreshes still waiting", async ({ page }) => {
  const app = await startBrowserApp(({ state }) => [
    200,
    {
      model: "jev-1.14.0",
      answers: { wants_refund: { type: "noul", noul: state.text.startsWith("Refund") ? 0.9 : 0.1 } },
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  ]);
  try {
    const errors = watchErrors(page);
    page.on("dialog", (dialog) => dialog.accept());
    await page.clock.install();
    await page.goto(`${app.base}/workbench#build`);
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    const rows = await openBulkWith(page, {
      wants_refund: { type: "noul", instructions: "Does `text` ask for a refund?" },
    });
    await rows.fill(
      ["Refund the missing bag", "Track the shipment"]
        .map((text) => JSON.stringify({ text, _expect: { wants_refund: text.startsWith("Refund") } }))
        .join("\n"),
    );
    await page.getByRole("textbox", { name: "Dataset name" }).fill("Support labels");
    await page.getByRole("button", { name: "Save rows and labels" }).click();
    const saved = page.locator('[data-dataset-id="support-labels"]');
    await openMore(saved.getByText("More dataset actions", { exact: true }));
    await page.locator("#bulk-run").click();
    await expect(page.locator("#calibrate")).toBeVisible();
    await expect(page.locator("#pol-t-0")).toBeEnabled();

    // Stop the page's clock, so each change below is still waiting to refresh when the copy loads.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2000));
    await page.locator("#cal-slider").fill("0.9");
    await page.locator("#pol-t-0").fill("0.9");
    await page.getByLabel("Cost of one wrong automated answer", { exact: true }).fill("20");
    await saved.getByRole("button", { name: "Load as copy", exact: true }).click();
    await expect(page.locator("#calibrate")).toHaveCount(0);
    await page.clock.runFor(1000);
    await expect(rows).toHaveValue(/Refund the missing bag/);
    expect(errors).toEqual([]);
  } finally {
    await app.close();
  }
});

test("a late score stays with its dataset even when the next one has identical rows and gates", async ({ page }) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    const save = await splitWriter(page, app.base);
    await save("Original", [0, 1]);
    await save("Copy", [0, 1]);
    await page.reload();
    const load = async (id) => {
      const card = page.locator(`[data-dataset-id="${id}"]`);
      await card.getByRole("button", { name: "Load", exact: true }).click();
      await expect(card.getByText("loaded", { exact: true })).toBeVisible();
    };
    await load("original");
    await page.locator("#bulk-run").click();
    const score = page.getByRole("button", { name: "Score this gate on 2 test rows · look 1" });
    const path = "**/api/workbench/datasets/test/score";
    const release = Promise.withResolvers();
    await page.route(path, async (route) => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await Promise.all([page.waitForRequest(path), score.click()]);
      await load("copy");
    } finally {
      release.resolve();
    }
    await expect(page.locator('[data-dataset-id="original"]').getByText(/· 1 look$/)).toBeVisible();
    await expect(score).toBeEnabled();
    await expect(page.getByRole("columnheader", { name: "accuracy on every test row" })).toHaveCount(0);
    expect(calls).toHaveLength(4);
  } finally {
    await app.close();
  }
});

async function saveRefundDataset(page, request, base, withCheck = true) {
  await page.goto(`${base}/workbench#bulk`);
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const post = (path, data) => request.post(`${base}${path}`, { data, headers: { "X-Jev-Token": token } });
  await expect(
    await post("/api/workbench/datasets", {
      name: "Refund checks",
      rows: [{ text: "Please refund the charge", channel: "email", region: "west", _expect: { refund: true } }],
      questions: { refund: { type: "noul", instructions: "Does the customer want a refund?" } },
    }),
  ).toBeOK();
  if (withCheck) {
    await expect(
      await post("/api/workbench/checks", {
        id: "refund-checks",
        check: { gates: { refund: 0.8 }, model: "jev-1.14.0", min_accuracy: 0.9 },
      }),
    ).toBeOK();
  }
  await page.reload();
}

test("a stale tab cannot overwrite or remove another tab's check or delete its dataset", async ({ page, request }) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    await saveRefundDataset(page, request, app.base, false);
    const other = await page.context().newPage();
    await other.goto(page.url());
    const button = (tab, name) => tab.getByRole("button", { name, exact: true });
    const write = async (tab, name, status, route = "checks") => {
      const pending = tab.waitForResponse(`**/api/workbench/${route}`);
      await button(tab, name).click();
      const response = await pending;
      expect(response.status()).toBe(status);
      return response.json();
    };
    for (const tab of [page, other]) {
      tab.on("dialog", (dialog) => dialog.accept());
      await button(tab, "Load").click();
      await expect(tab.getByText("loaded", { exact: true })).toBeVisible();
      await tab.locator("#bulk-run").click();
      await tab.locator("#check-accuracy").fill(tab === page ? "86" : "94");
    }

    const save = "Save check to refund-checks";
    const replace = "Replace the saved check";
    await button(page, "Advanced").click();
    const rules = "if refund = yes then refund = no"; // deliberately hold the only row for review
    await page.locator("#rules-text").fill(rules);
    await button(page, "Check rules").click();
    await expect(page.locator("#pol-out").getByText("held by a rule")).toBeVisible();
    await page.getByLabel("Required slice field").selectOption("channel");
    await button(page, "Add slice target").click();
    await page.getByLabel("channel = email: accurate, at least").fill("93");
    await other.getByLabel("Required slice field").selectOption("region");
    await button(other, "Add slice target").click();
    await write(other, save, 200);
    await write(page, save, 400);
    await expect(page.getByRole("alert").filter({ hasText: "Select Load" })).toBeVisible();
    await button(page, "Load").click();
    await expect(page.getByText(/94\.0% accurate/)).toBeVisible();
    await expect(button(page, replace)).toBeVisible();

    await other.locator("#check-accuracy").fill("97");
    await other.getByLabel("region = west: accurate, at least").fill("98");
    await write(other, replace, 200);
    await write(page, replace, 400);
    await openMore(page.getByText("More check actions", { exact: true }));
    await write(page, "Remove check", 400, "checks/delete");
    await openMore(page.getByText("More dataset actions", { exact: true }));
    await write(page, "Delete refund-checks", 400, "datasets/delete");
    await expect(page.locator("#check-accuracy")).toHaveValue("86");

    await button(page, "Load").click();
    await expect(page.getByText(/97\.0% accurate/)).toBeVisible();
    const retried = await write(page, replace, 200);
    expect(retried.dataset.check.rules).toBe(rules);
    expect(retried.dataset.check.slice_targets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "channel", value: "email", min_accuracy: 0.93 }),
        expect.objectContaining({ field: "region", value: "west", min_accuracy: 0.98 }),
      ]),
    );
    await write(page, "Remove check", 200, "checks/delete");
    await write(page, save, 200);
    await expect(page.getByText(/86\.0% accurate/)).toBeVisible();
    await write(page, "Delete refund-checks", 200, "datasets/delete");
    await expect(page.getByText(/No saved datasets yet/)).toBeVisible();
    expect(calls).toHaveLength(2);
  } finally {
    await app.close();
  }
});

test("a stale tab cannot overwrite another tab's labeling guidelines", async ({ page, request }) => {
  const app = await refundApp([]);
  try {
    await saveRefundDataset(page, request, app.base, false);
    const other = await page.context().newPage();
    await other.goto(page.url());
    const note = (tab) => tab.getByRole("textbox", { name: "Labeling note for refund" });
    const save = async (tab, text, status) => {
      await note(tab).fill(text);
      const pending = tab.waitForResponse("**/api/workbench/datasets/guidelines/save");
      await tab.getByRole("button", { name: "Save guidelines" }).click();
      expect((await pending).status()).toBe(status);
    };
    for (const tab of [page, other]) {
      tab.on("dialog", (dialog) => dialog.accept());
      await openMore(tab.getByText("More dataset actions", { exact: true }));
      await tab.getByRole("button", { name: "Guidelines", exact: true }).click();
      await expect(note(tab)).toBeVisible();
    }
    await save(other, "Yes when the customer asks for money back", 200);
    await save(page, "Draft from the stale tab", 400);
    await expect(page.getByRole("alert").filter({ hasText: "Select Load guidelines" })).toBeVisible();
    await expect(note(page)).toHaveValue("Draft from the stale tab");

    await page.getByRole("button", { name: "Load guidelines" }).click();
    await expect(note(page)).toHaveValue("Yes when the customer asks for money back");
    await save(page, "Yes for money back, not a replacement", 200);
    await save(page, "Second save from the same tab", 200);
    const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
    const saved = await request.post(`${app.base}/api/workbench/datasets/guidelines`, {
      data: { id: "refund-checks" },
      headers: { "X-Jev-Token": token },
    });
    expect((await saved.json()).guidelines).toEqual({ refund: { note: "Second save from the same tab" } });
  } finally {
    await app.close();
  }
});

test("saved checks and version comparisons ignore repeat clicks and require a fresh spend preview after a model edit", async ({
  page,
  request,
}) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    await saveRefundDataset(page, request, app.base);

    const dataset = page.locator('[data-dataset-id="refund-checks"]');
    const estimate = "**/api/workbench/estimate";
    for (const kind of ["check", "upgrade"]) {
      const upgrade = kind === "upgrade";
      if (upgrade) {
        await openMore(dataset.getByText("More check actions", { exact: true }));
        await dataset.getByRole("button", { name: "Try a new version" }).click();
      }
      const model = dataset.getByLabel(upgrade ? /^Model to try for/ : /^Model to ask for/);
      const button = dataset.getByRole("button", { name: upgrade ? "Compare · 2 calls" : "Run check · 1 call" });
      await model.fill("jev-1.13.1");
      await expect(dataset.getByText(upgrade ? /^2 calls · ≤/ : /^1 call · ≤/)).toBeVisible();

      let release;
      const delayed = new Promise((resolve) => {
        release = resolve;
      });
      const isOriginalPreview = (req) => {
        const body = req.postDataJSON();
        return body.kind === kind && body.model === "jev-1.13.1";
      };
      let previews = 0;
      await page.route(estimate, async (route) => {
        if (isOriginalPreview(route.request())) {
          previews++;
          await delayed;
        }
        await route.continue();
      });
      const before = calls.length;
      try {
        await Promise.all([
          page.waitForRequest((req) => req.url().endsWith("/estimate") && isOriginalPreview(req)),
          button.dblclick(),
        ]);
        await model.fill("jev-1.13.0");
      } finally {
        release();
      }
      const retry = upgrade ? "Compare again" : "Run again";
      await expect(
        page.getByRole("alert").filter({ hasText: `The saved check or model changed. ${retry}` }),
      ).toBeVisible();
      expect(previews).toBe(1);
      expect(calls).toHaveLength(before);
      await page.unroute(estimate);

      const path = upgrade ? "/api/workbench/checks/upgrade" : "/api/workbench/checks/run";
      const [response] = await Promise.all([page.waitForResponse((res) => res.url().endsWith(path)), button.click()]);
      expect(response.ok()).toBe(true);
      expect(response.request().postDataJSON()).toEqual({
        id: "refund-checks",
        model: "jev-1.13.0",
        preview_revision: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(calls.slice(before).sort()).toEqual(upgrade ? ["jev-1.13.0", "jev-1.14.0"] : ["jev-1.13.0"]);
    }
  } finally {
    await app.close();
  }
});

test("an old comparison cannot overwrite a check moved in another tab", async ({ page, request }) => {
  const calls = [];
  const app = await refundApp(calls);
  try {
    await saveRefundDataset(page, request, app.base);
    const other = await page.context().newPage();
    await other.goto(page.url());
    const compare = async (tab, model) => {
      await openMore(tab.getByText("More check actions", { exact: true }));
      await tab.getByRole("button", { name: "Try a new version" }).click();
      await tab.getByLabel(/^Model to try for/).fill(model);
      await tab.getByRole("button", { name: "Compare · 2 calls" }).click();
      await expect(tab.getByRole("button", { name: `Move to ${model}, same thresholds` })).toBeVisible();
    };
    const move = async (tab, name) => {
      tab.once("dialog", (dialog) => dialog.accept());
      const saved = tab.waitForResponse("**/api/workbench/checks");
      await tab.getByRole("button", { name }).click();
      return saved;
    };
    await compare(page, "jev-1.15.0");
    await compare(other, "jev-1.16.0");
    expect((await move(other, "Move to jev-1.16.0, same thresholds")).ok()).toBe(true);
    const stale = await move(page, "Move to jev-1.15.0, new thresholds");
    expect(stale.status()).toBe(400);
    await expect(page.getByRole("alert").filter({ hasText: "Compare again" })).toBeVisible();
    expect(calls).toHaveLength(4);

    await page.reload();
    await expect(page.getByText(/asks jev-1\.16\.0/)).toBeVisible();
    await compare(page, "jev-1.15.0");
    const fresh = await move(page, "Move to jev-1.15.0, new thresholds");
    expect(fresh.ok()).toBe(true);
    expect((await fresh.json()).dataset.check).toMatchObject({ model: "jev-1.15.0", gates: { refund: 0 } });
    expect(calls.slice(4).sort()).toEqual(["jev-1.15.0", "jev-1.16.0"]);
  } finally {
    await app.close();
  }
});

test("drift and version comparisons distinguish requested models from reported versions", async ({ page, request }) => {
  const app = await startBrowserApp(({ state, model }) => {
    const unversioned =
      state.text === "New refund request" || (model === "jev-1.15.0" && state.text === "Refund my bag");
    const omitModel = ["jev-1.14.0", "jev-1.18.0"].includes(model) && state.text === "Refund my bag";
    return [
      200,
      {
        model: omitModel ? undefined : unversioned ? "jev-preview" : model === "jev-1.16.0" ? "jev-1.17.0" : model,
        answers: { refund: { type: "noul", noul: 0.99 } },
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    ];
  });
  try {
    await page.goto(`${app.base}/workbench#bulk`);
    const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
    const post = (path, data) =>
      request.post(`${app.base}/api/workbench${path}`, { data, headers: { "X-Jev-Token": token } });
    await expect(
      await post("/datasets", {
        name: "Refund requests",
        rows: ["Refund my order", "Refund my bag"].map((text) => ({ text, _expect: { refund: true } })),
        questions: { refund: { type: "noul", instructions: "Does the customer want a refund?" } },
      }),
    ).toBeOK();
    await expect(
      await post("/checks", {
        id: "refund-requests",
        check: { gates: { refund: 0.8 }, model: "jev-1.14.0", tuned_on: "jev-1.13.0", min_accuracy: 0.9 },
      }),
    ).toBeOK();
    await page.reload();

    const dataset = page.locator('[data-dataset-id="refund-requests"]');
    await dataset.getByRole("button", { name: "Run check · 2 calls" }).click();
    const report = dataset.locator(".check-report");
    await expect(report.getByText("2 rows · asked jev-1.14.0, reported jev-1.14.0")).toBeVisible();
    await expect(report.getByText("1 answered row without a reported version.")).toBeVisible();

    await openMore(dataset.getByText("More check actions", { exact: true }));
    await dataset.getByRole("button", { name: "Compare new rows" }).click();
    await dataset.getByRole("textbox", { name: /^New rows to compare with/ }).fill("New refund request");
    await dataset.getByRole("button", { name: "Compare · 3 calls" }).click();
    const driftReport = dataset.locator(".check-report").filter({ hasText: /dataset rows · \d+ new rows · asked/ });
    await expect(driftReport.getByText(/asked jev-1\.14\.0, reported jev-1\.14\.0, jev-preview/)).toBeVisible();
    await expect(
      driftReport.getByText("2 answered rows without a reported version (1 from the dataset, 1 from new rows)."),
    ).toBeVisible();
    await expect(
      driftReport.getByText(/reported a version were answered by jev-1\.14\.0.*tuned on answers from jev-1\.13\.0/),
    ).toBeVisible();

    await dataset.getByRole("button", { name: "Try a new version" }).click();
    const model = dataset.getByLabel(/^Model to try for/);
    const compare = dataset.getByRole("button", { name: "Compare · 4 calls" });
    await model.fill("jev-1.15.0");
    await compare.click();
    await expect(dataset.getByText("The candidate side has 1 answered row without a reported version.")).toBeVisible();
    await expect(dataset.getByRole("button", { name: /^Move to/ })).toHaveCount(0);

    await model.fill("jev-1.18.0");
    await compare.click();
    await expect(dataset.getByText(/asked jev-1\.18\.0, reported jev-1\.18\.0/)).toBeVisible();
    await expect(dataset.getByText("The candidate side has 1 answered row without a reported version.")).toBeVisible();
    await expect(dataset.getByRole("button", { name: /^Move to/ })).toHaveCount(0);

    await model.fill("jev-1.16.0");
    await compare.click();
    await expect(dataset.getByText(/asked jev-1\.16\.0, reported jev-1\.17\.0/)).toBeVisible();
    await expect(dataset.getByRole("button", { name: "Move to jev-1.17.0, same thresholds" })).toBeVisible();
  } finally {
    await app.close();
  }
});
