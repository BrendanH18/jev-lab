import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp } from "./app.mjs";

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(() => [500, { detail: "Unexpected model call" }]);
});
test.afterAll(async () => {
  await app?.close();
});

test("Examples preserves the outline and keyboard position through pins, filtering and reset", async ({ page }) => {
  await page.goto(`${app.base}/workbench#examples`);
  const guardrail = page.locator('[data-example-id="llm-guardrail"]');
  await guardrail.getByText("Question outline", { exact: true }).click();
  const outcomes = guardrail.getByText("jailbreak · noul · 2 criteria", { exact: true });
  await expect(outcomes).toBeVisible();
  await guardrail.getByRole("button", { name: "Pin example: Guardrail for an LLM app" }).press("Space");
  await expect(guardrail.getByRole("button", { name: "Unpin example: Guardrail for an LLM app" })).toBeFocused();
  await expect(outcomes).toBeVisible();
  await openMore(page.getByText("Filters and tools", { exact: true }));
  const showAll = page.getByRole("button", { name: "Pin shown examples", exact: true });
  await showAll.press("Space");
  await expect(showAll).toBeFocused();

  const search = page.getByRole("searchbox", { name: "Search examples" });
  await search.fill("Bugs or integration problems");
  await expect(page.getByRole("heading", { name: "Support ticket triage" })).toBeVisible();
  await expect(guardrail).toHaveCount(0);
  await page.getByRole("button", { name: "Reset example view" }).press("Space");
  await expect(search).toBeFocused();
  await expect(outcomes).toBeVisible();
});

test("Open in Build updates browser history only when the example is accepted", async ({ page }) => {
  await page.goto(`${app.base}/workbench#examples`);
  const open = page.getByRole("button", { name: "Open in Build: Support ticket triage" });
  await open.click();
  await expect(page).toHaveURL(`${app.base}/workbench#build`);
  await page.getByRole("textbox", { name: "Request state" }).fill("Unfinished edit");
  await page.goBack();
  await expect(open).toBeVisible();
  page.once("dialog", (dialog) => dialog.dismiss());
  await open.click();
  await expect(page).toHaveURL(`${app.base}/workbench#examples`);
  await page.getByRole("tab", { name: "Build", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue("Unfinished edit");
});
