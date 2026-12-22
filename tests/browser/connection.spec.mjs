import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { fakeAnswers, startBrowserApp } from "./app.mjs";

// Each test changes the running server's credentials. Give it its own server, stub and temporary .env.
const calls = [];
let app;
test.beforeEach(async ({ page }) => {
  calls.length = 0;
  app = await startBrowserApp(({ model, questions }, { headers }) => {
    calls.push(headers.authorization);
    return [200, { model, answers: fakeAnswers(questions), usage: { input_tokens: 12 } }];
  });
  await page.goto(`${app.base}/workbench`);
});
test.afterEach(async () => {
  await app?.close();
});

for (const save of [false, true]) {
  const source = save ? "file" : "memory";
  test(`connect, use and forget a key from ${source} without returning it to the page`, async ({ page }) => {
    const key = "synthetic-harbor-key";
    const env = join(dirname(app.workbenchDir), ".env");
    const pill = page.locator("#key-pill");
    const dialog = page.getByRole("dialog", { name: "API key & safety" });
    const run = page.getByRole("button", { name: "Run", exact: true });
    await pill.click();
    await dialog.getByRole("button", { name: "Ignore env key for this run" }).click();
    await expect(pill).toContainText("Connect");

    // Try a real call with no key, then connect from the dialog it opens.
    await run.click();
    const input = dialog.getByLabel("TypeSafe API key");
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("type", "password");
    await expect(dialog.getByRole("alert")).toHaveText("Connect a key to make live calls.");
    expect(calls).toEqual([]);
    const saveKey = dialog.getByRole("checkbox", { name: /Save to/ });
    await expect(saveKey).toBeChecked();
    if (!save) await saveKey.press("Space");
    await input.fill(key);
    const connected = page.waitForResponse("**/api/key");
    await input.press("Enter");
    const reply = await (await connected).json();
    expect(reply).toMatchObject({ configured: true, key_source: source, saved: save });
    expect(JSON.stringify(reply)).not.toContain(key);
    await expect(dialog).toHaveCount(0);
    if (save) {
      expect(await readFile(env, "utf8")).toBe(`TYPESAFE_API_KEY=${key}\n`);
      expect((await stat(env)).mode & 0o777).toBe(0o600);
    } else await expect(stat(env)).rejects.toMatchObject({ code: "ENOENT" });

    await page.reload();
    await expect(pill).toContainText("jev-1.14.0");
    expect(await page.content()).not.toContain(key);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(key);
    const answer = page.waitForResponse("**/api/workbench/run");
    await run.click();
    await expect(page.locator("#build-answers .ans").first()).toBeVisible();
    expect(await (await answer).text()).not.toContain(key);
    expect(calls).toEqual([`Bearer ${key}`]);

    await pill.click();
    await dialog.getByRole("button", { name: /Forget key/ }).click();
    await expect(pill).toContainText("Connect");
    await expect(stat(env)).rejects.toMatchObject({ code: "ENOENT" });
    await page.reload();
    await run.click();
    await expect(input).toBeFocused();
    expect(calls).toHaveLength(1);
  });
}

for (const path of ["/api/models", "/api/workbench/run"]) {
  test(`a stale session blocks ${path} until reload`, async ({ page }) => {
    const listModels = path === "/api/models";
    const action = listModels ? page.locator("#key-pill") : page.getByRole("button", { name: "Run", exact: true });
    // Simulate a tab left open across a restart. Let the real server decide whether to accept the request.
    await page.route(`${app.base}${path}`, (route) =>
      route.continue({ headers: { ...route.request().headers(), "x-jev-token": "previous-session" } }),
    );
    const request = async () => {
      const response = page.waitForResponse(`${app.base}${path}`);
      await action.click();
      return response;
    };
    const blocked = await request();
    expect(blocked.status()).toBe(403);
    expect(await blocked.json()).toMatchObject({ reason: "token" });
    await expect(page.locator(".toast.error")).toHaveText("Session changed. Reload the page.");
    expect(calls).toEqual([]);

    await page.unroute(`${app.base}${path}`);
    await page.reload();
    expect((await request()).status()).toBe(200);
    if (listModels) await expect(page.getByRole("combobox", { name: "Model", exact: true })).toHaveValue("jev-1.14.0");
    else await expect(page.locator("#build-answers .ans").first()).toBeVisible();
    expect(calls).toHaveLength(listModels ? 0 : 1);
    await expect(page.locator(".toast.error")).toHaveCount(0);
  });
}
