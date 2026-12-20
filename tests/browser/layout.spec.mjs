// Every page with results on it holds its layout at phone, tablet and desktop widths in both themes: nothing runs off
// the side, no label is cut short, text from the stylesheets stays on the size scale in docs/design.md, and the
// pages work under a policy that blocks inline styles.
import { expect, test } from "@playwright/test";
import { fakeAnswers, startBrowserApp, watchErrors } from "./app.mjs";

const WIDTHS = [390, 820, 1440];
const THEMES = ["light", "dark"];

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(({ questions }) => {
    const answers = fakeAnswers(questions, { picks: { tool: "create_task", intent: "order_status" }, score: 1 });
    for (const [id, answer] of Object.entries(answers)) {
      // Counter asks for a probability per option.
      if (answer.type === "choice")
        for (const option of Object.keys(questions[id].criteria)) answer.probabilities[option] ??= 0;
      if (id.endsWith(".where")) Object.assign(answer, { choice: "L003", probabilities: { L003: 1 } });
    }
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 90, output_tokens: 14 } }];
  });
});
test.afterAll(() => app?.close());

// What breaks the layout on the page as it stands, one line per finding.
function audit() {
  const SIZES = [12, 13, 14, 16, 20, 28];
  const found = [];
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}.${[...el.classList].join(".")}`;
  const say = (problem, el) => found.push(`${problem}: ${name(el)} "${el.textContent.trim().slice(0, 40)}"`);
  if (document.documentElement.scrollWidth > innerWidth)
    found.push(`the page is ${document.documentElement.scrollWidth}px wide`);
  for (const el of document.querySelectorAll("body *")) {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.closest("svg, .drawer"))
      continue;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    if (box.right > innerWidth + 1) {
      let parent = el.parentElement;
      while (parent && !/auto|scroll|hidden/.test(getComputedStyle(parent).overflowX)) parent = parent.parentElement;
      if (!parent) say("off the side", el);
    }
    if (el.matches(".btn, .badge, .tab, .chip, .tile, h1, h2, h3") && el.scrollWidth > el.clientWidth + 1)
      say("cut short", el);
    const next = el.nextElementSibling?.getBoundingClientRect();
    if (
      next?.width &&
      /grid|flex/.test(getComputedStyle(el.parentElement).display) &&
      [el, el.nextElementSibling].every((item) => /static|relative/.test(getComputedStyle(item).position)) &&
      Math.min(box.right, next.right) - Math.max(box.left, next.left) > 2 &&
      Math.min(box.bottom, next.bottom) - Math.max(box.top, next.top) > 2
    )
      say("overlaps the next item", el);
    const own = [...el.childNodes].some((node) => node.nodeType === 3 && node.data.trim());
    const size = Number.parseFloat(getComputedStyle(el).fontSize);
    if (own && !SIZES.includes(size) && !el.matches(".risk-num")) say(`${size}px text`, el);
  }
  return [...new Set(found)];
}

async function holds(page, label) {
  for (const theme of THEMES)
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      expect.soft(await page.evaluate(audit), `${label}, ${width}px, ${theme}`).toEqual([]);
    }
}

const button = (page, name) => page.getByRole("button", { name }).first();
const PAGES = {
  "/": async (page) => {
    await page.locator("#play-examples button").first().click();
    await expect(page.locator("#play-answers .ans").first()).toBeVisible();
  },
  "/shield": async (page) => {
    await page.locator("#inbox button").first().click();
    await expect(page.locator("#result-panel .verdict")).toBeVisible();
    await button(page, /Scan whole inbox/).click();
    await expect(page.locator("#batch-panel .batch-sender").first()).toBeVisible();
  },
  "/dispatch": async (page) => {
    await page.locator("#examples button").first().click();
    await expect(page.locator("#read .decision")).toBeVisible();
  },
  "/autopilot": async (page) => {
    await button(page, "Run the inbox").click();
    await expect(page.locator("#rows .row").first()).toBeVisible();
    await expect(page.locator("#rows .queued")).toHaveCount(0);
  },
  "/claims": async (page) => {
    await page.locator("#claim-form .thumb").first().click();
    await button(page, "Check claim").click();
    await expect(page.locator("#result .decision")).toBeVisible();
  },
  "/reviews": async (page) => {
    await button(page, "Triage review").click();
    await expect(page.locator("#result .decision")).toBeVisible();
  },
  "/find": async (page) => {
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect(page.locator("#results .result").first()).toBeVisible();
  },
  "/play": async (page) => {
    await button(page, "Is it alive?").click();
    await expect(page.locator("#board .turn").first()).toBeVisible();
  },
  "/counter": async (page) => {
    await button(page, /Next sample turn/).click();
    await expect(page.locator("#result svg").first()).toBeVisible();
  },
};

async function open(page, path) {
  const errors = watchErrors(page);
  await page.route(`${app.base}/**`, async (route) => {
    if (route.request().resourceType() !== "document") return route.continue();
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "content-security-policy": "style-src 'self'" },
    });
  });
  await page.goto(app.base + path);
  await expect(page.locator("h1")).toBeVisible();
  return errors;
}

for (const [path, fill] of Object.entries(PAGES)) {
  test(`${path} holds its layout at every width in both themes`, async ({ page }) => {
    const errors = await open(page, path);
    await fill(page);
    await holds(page, path);
    expect(errors).toEqual([]);
  });
}

test("Claims and Compare show their main button before any scrolling", async ({ page }) => {
  const sizes = [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ];
  const onScreen = async (selector) => {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expect(page.locator(selector)).toBeInViewport({ ratio: 1 });
    }
  };
  await open(page, "/claims");
  await onScreen("#run");
  await page.goto(`${app.base}/workbench`);
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  await page.getByRole("tab", { name: "Compare", exact: true }).click();
  await page.evaluate(() => scrollTo(0, 0));
  await onScreen("#cmp-run");
});

test("every Workbench tab holds its layout at every width in both themes", async ({ page }) => {
  const errors = await open(page, "/workbench");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator("#build-answers .ans").first()).toBeVisible();
  await holds(page, "Build");
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  const tabs = page.locator("#tabs").getByRole("tab");
  for (const name of await tabs.allTextContents()) {
    await page.locator("#tabs").getByRole("tab", { name }).click();
    await expect(page.locator("#view .panel").first()).toBeVisible();
    if (name.startsWith("Bulk")) {
      await page.getByRole("button", { name: "Load sample rows", exact: true }).click();
      await page.locator("#bulk-run").click();
      await expect(page.locator("#calibrate")).toBeVisible();
    }
    await holds(page, name);
  }
  expect(errors).toEqual([]);
});
