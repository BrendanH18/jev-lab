// Every page with results on it holds its layout at phone, tablet and desktop widths in both themes: nothing runs off
// the side, no label is cut short, text from the stylesheets stays on the size scale in docs/design.md, and the
// pages work under a policy that blocks inline styles. At phone width every page, Workbench panel and dialog also
// keeps each control inside the panel that holds it, and the main buttons stay in reach.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { fakeAnswers, openMore, startBrowserApp, watchErrors } from "./app.mjs";

const WIDTHS = [390, 820, 1440];
const PHONE = { width: 390, height: 844 };
const THEMES = ["light", "dark"];

function respond({ questions, state }) {
  // Bulk rows that fail, for the retry chooser.
  if (String(state?.text).startsWith("fail")) return [422, { detail: { message: "Stub row failure" } }];
  const answers = fakeAnswers(questions, { picks: { tool: "create_task", intent: "order_status" }, score: 1 });
  for (const [id, answer] of Object.entries(answers)) {
    // Counter asks for a probability per option.
    if (answer.type === "choice")
      for (const option of Object.keys(questions[id].criteria)) answer.probabilities[option] ??= 0;
    if (id.endsWith(".where")) Object.assign(answer, { choice: "L003", probabilities: { L003: 1 } });
  }
  return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 90, output_tokens: 14 } }];
}

let app;
test.beforeAll(async () => {
  app = await startBrowserApp(respond);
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
      if (width === PHONE.width) expect.soft(await page.evaluate(spills), `${label}, ${width}px`).toEqual([]);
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
    await openDisclosures(page);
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

// ---------- phones ----------
// What runs out of its place at the page's current size, one line per finding: the page scrolling sideways, any area
// but a wide table's that scrolls sideways (generated code wraps instead), text running out of a button, and a visible
// control or code block outside the panel, dialog or bar that holds it.
function spills() {
  const found = [];
  const name = (el) =>
    `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${[...el.classList].map((c) => `.${c}`).join("")}`;
  const text = (el) => (el.textContent || el.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
  const say = (problem, el) => found.push(`${problem}: ${name(el)} "${text(el).slice(0, 40)}"`);
  const shown = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const width = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > width)
    found.push(`the page scrolls sideways: ${document.documentElement.scrollWidth}px wide`);
  for (const el of document.querySelectorAll("body *"))
    if (
      /auto|scroll/.test(getComputedStyle(el).overflowX) &&
      el.scrollWidth > el.clientWidth + 1 &&
      !el.querySelector("table") &&
      shown(el)
    )
      say("scrolls sideways", el);
  const HOLDERS = ".panel, [role='dialog'], .drawer, .demos-menu, .topbar, .toast";
  for (const el of document.querySelectorAll(
    "button, a.btn, summary, label.toggle, .chip, .tab, input, select, textarea, pre",
  )) {
    if (!shown(el)) continue;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    // Text cut short on purpose, with an ellipsis, stays inside its control.
    const runsOut = el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "visible";
    if (el.matches("button, a.btn, summary, label") && runsOut) say("text runs out of", el);
    // In a scroll area or a layer of its own, that holds the control instead.
    const holder = el.parentElement.closest(HOLDERS);
    let layered = false;
    for (let up = el.parentElement; up && up !== holder; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (/auto|scroll|hidden|clip/.test(style.overflowX) || /fixed|sticky|absolute/.test(style.position))
        layered = true;
    }
    const edge = holder ? holder.getBoundingClientRect() : { left: 0, right: width };
    if (!layered && (box.left < edge.left - 1 || box.right > edge.right + 1))
      say(`spills out of ${holder ? name(holder) : "the page"}`, el);
  }
  // Copy laid over wrapped code hides the start of the text it copies.
  for (const copy of document.querySelectorAll(".code > .copy")) {
    const pre = copy.parentElement.querySelector("pre");
    if (!pre || !shown(copy) || !shown(pre)) continue;
    const [a, b] = [copy.getBoundingClientRect(), pre.getBoundingClientRect()];
    if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) say("covers its code", copy);
  }
  return [...new Set(found)];
}

async function fits(page, label) {
  expect.soft(await page.evaluate(audit), `${label}, 390px`).toEqual([]);
  expect.soft(await page.evaluate(spills), `${label}, 390px`).toEqual([]);
}

// Open every disclosure on the page, and the ones they reveal, as a person would to reach every control.
async function openDisclosures(page) {
  for (let round = 0; round < 4; round++) {
    const opened = await page.evaluate(() => {
      const closed = [...document.querySelectorAll("main details:not([open])")].filter((d) => d.checkVisibility());
      for (const details of closed) details.open = true;
      return closed.length;
    });
    if (!opened) return;
    await page.waitForTimeout(100); // toggle events, and the redraws some of them start
  }
}

test("the shared dialogs and the Demos menu fit a phone", async ({ page }) => {
  await page.setViewportSize(PHONE);
  const errors = await open(page, "/shield");
  await PAGES["/shield"](page); // a result to inspect
  const dialogs = [
    ["API key & safety", () => page.locator("#key-pill").click()],
    ["Command palette", () => page.keyboard.press("Control+k")],
    ["Keyboard shortcuts", () => page.keyboard.press("?")],
    ["Request inspector", () => page.getByRole("button", { name: "Inspect JSON" }).first().click()],
  ];
  for (const [name, show] of dialogs) {
    await show();
    await expect(page.getByRole("dialog", { name })).toBeVisible();
    await fits(page, name);
    await page.keyboard.press("Escape");
    await expect(page.locator("[role='dialog']:not([inert])")).toHaveCount(0); // the inspector stays, inert
  }
  await page.locator(".nav > button").click();
  await expect(page.locator("#demos-menu")).toBeVisible();
  await fits(page, "Demos menu");
  expect(errors).toEqual([]);
});

// A saved dataset and check whose name has nowhere to break, as a file name gives, for the buttons that quote it.
const SAVED_NAME = "harbor_support_queue_export_2026_12_21";
const SAVED_QUESTIONS = {
  urgent: { type: "noul", instructions: "Does the customer need a reply today?" },
  department: {
    type: "choice",
    instructions: "Which Harbor Coffee Co. team should answer `text`?",
    criteria: { billing: "Charges and refunds", shipping: "Delivery and tracking" },
  },
};
async function saveDataset(page, request, { test = false } = {}) {
  const token = await page.locator('meta[name="jev-csrf"]').getAttribute("content");
  const post = async (path, data) => {
    const response = await request.post(`${app.base}/api/workbench/${path}`, {
      headers: { "X-Jev-Token": token },
      data,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  };
  const rows = ["Refund my duplicate charge", "Where is order 1044?", "My grinder arrived cracked"].map((text, i) => ({
    text,
    _expect: { urgent: i !== 1, department: i === 1 ? "shipping" : "billing" },
  }));
  const { dataset } = await post("datasets", { name: SAVED_NAME, questions: SAVED_QUESTIONS, rows });
  await post("checks", { id: dataset.id, check: { gates: { urgent: 0.8 }, model: "jev-1.14.0", min_accuracy: 0.8 } });
  if (test)
    await post("items", {
      name: "Duplicate charge",
      state: { text: "Refund my duplicate charge" },
      questions: SAVED_QUESTIONS,
      expect: {},
    });
  await page.reload();
  return page.locator(`[data-dataset-id="${dataset.id}"]`);
}

test("every Workbench panel fits a phone in Basic and Advanced", async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(PHONE);
  const errors = await open(page, "/workbench");
  const card = await saveDataset(page, request, { test: true });

  // Build, with every panel its buttons open.
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.locator("#build-answers .ans").first()).toBeVisible();
  await page.getByRole("button", { name: "Save as test", exact: true }).click();
  await page.getByRole("button", { name: "Check questions", exact: true }).click();
  await page.getByRole("button", { name: "Export code", exact: true }).click();
  for (const language of ["Python SDK", "JavaScript SDK", "curl"]) {
    await page.locator("#export").getByRole("button", { name: language, exact: true }).click();
    await fits(page, `Build, ${language} export`);
  }
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await openDisclosures(page);
  await fits(page, "Build");

  // Bulk after a run with failed rows, the saved dataset's check, its gate code, Review queue and new traffic.
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  await page
    .locator("#bulk-rows")
    .getByRole("textbox")
    .fill("Refund my duplicate charge\nfail this row\nWhere is order 1044?");
  await page.locator("#bulk-run").click();
  await expect(page.locator("#bulk-retry-summary")).toBeVisible();
  await card.getByRole("button", { name: /^Run check/ }).click();
  await expect(card.locator(".check-report").first()).toBeVisible();
  await openMore(card.getByText("More check actions", { exact: true }));
  await card.getByRole("button", { name: "Export as code", exact: true }).click();
  await expect(page.locator("#gate-code")).toBeVisible();
  await card.getByRole("button", { name: "Review queue", exact: true }).click();
  await card.getByRole("textbox", { name: /^Gate decisions for/ }).fill(
    ["Refund the gift card", "Cancel order 1050"]
      .map((text) =>
        JSON.stringify({
          route: "review",
          row: { text },
          answers: { urgent: { type: "noul", noul: 0.6 } },
          held: ["urgent"],
        }),
      )
      .join("\n"),
  );
  await card.getByRole("button", { name: "Read decisions", exact: true }).click();
  await card.getByRole("button", { name: "Compare new rows", exact: true }).click();
  await card
    .getByRole("textbox", { name: /^New rows to compare with/ })
    .fill("Espresso machine leaking\nGift card balance");
  await card.getByRole("button", { name: /^Compare · \d+ calls$/ }).click();
  await card.getByRole("button", { name: /^Label new traffic/ }).click();
  await openDisclosures(page);
  await fits(page, "Bulk");
  // Both queues end with a button that quotes the dataset's name.
  const adds = card.getByRole("button", { name: new RegExp(`^Add \\d+ labeled rows? to “${SAVED_NAME}”$`) });
  await expect(adds).toHaveCount(2);
  for (const add of await adds.all()) {
    const [inside, cut] = await add.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const panel = el.closest(".panel").getBoundingClientRect();
      return [box.left >= panel.left && box.right <= panel.right, el.scrollWidth > el.clientWidth];
    });
    expect({ inside, cut }).toEqual({ inside: true, cut: false });
  }

  // Advanced: every tab, with Compare's report and the extra Bulk panels.
  await page.getByRole("button", { name: "Advanced", exact: true }).click();
  for (const name of await page.locator("#tabs").getByRole("tab").allTextContents()) {
    await page.locator("#tabs").getByRole("tab", { name }).click();
    await expect(page.locator("#view .panel").first()).toBeVisible();
    if (name === "Compare") {
      const variant = JSON.stringify({ urgent: SAVED_QUESTIONS.urgent });
      await page.getByLabel("Variant A questions as JSON").fill(variant);
      await page.getByLabel("Variant B questions as JSON").fill(variant);
      await page
        .getByLabel("Rows, shared with the Bulk tab")
        .fill(["one", "two", "three"].map((text) => JSON.stringify({ text, _expect: { urgent: true } })).join("\n"));
      await page.locator("#cmp-run").click();
      await expect(page.locator("#cas-code")).toBeVisible();
    }
    await openDisclosures(page);
    await fits(page, `Advanced ${name}`);
  }
  expect(errors).toEqual([]);
});

test("Bulk shows Run on a phone's first screen, and the page clears it", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await open(page, "/workbench");
  const run = page.locator("#bulk-run");
  for (const view of ["Basic", "Advanced"]) {
    await page.getByRole("button", { name: view, exact: true }).click();
    await page.getByRole("tab", { name: "Bulk", exact: true }).click();
    await expect(page.locator("#bulk-run + span")).toHaveText(/^\d+ calls · ≤ /);
    await page.evaluate(() => scrollTo(0, 0));
    await expect(run, view).toBeInViewport({ ratio: 1 });
    // Where Run floats over the page, the end of the page scrolls clear of it.
    const covered = await run.evaluate((button) => {
      const bar = button.parentElement;
      if (getComputedStyle(bar).position !== "fixed") return 0;
      scrollTo(0, document.documentElement.scrollHeight);
      return document.querySelector("#view").getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
    });
    expect(covered, view).toBeLessThanOrEqual(0);
  }
});

test("generated code wraps on a phone, and Copy and Download give its text byte for byte", async ({
  page,
  context,
  request,
}) => {
  await context.grantPermissions(["clipboard-write"], { origin: app.base });
  await context.grantPermissions(["clipboard-read"], { origin: app.stubUrl });
  const clipboard = async () => {
    const reader = await context.newPage(); // the app's Permissions-Policy denies it clipboard-read
    try {
      await reader.goto(app.stubUrl);
      return await reader.evaluate(() => navigator.clipboard.readText());
    } finally {
      await reader.close();
    }
  };
  await page.setViewportSize(PHONE);
  await open(page, "/workbench");
  const card = await saveDataset(page, request);
  const exported = page.waitForResponse((response) => response.url().endsWith("/api/workbench/export"));
  await page.getByRole("button", { name: "Export code", exact: true }).click();
  const code = await (await exported).json();
  const panel = page.locator("#export");
  for (const [key, language] of [
    ["python", "Python SDK"],
    ["javascript", "JavaScript SDK"],
    ["curl", "curl"],
  ]) {
    await panel.getByRole("button", { name: language, exact: true }).click();
    const pre = panel.locator("pre");
    await expect(pre).toHaveText(code[key], { useInnerText: false });
    // Selecting the code by hand copies the same text wrapped as unwrapped: wrapping adds no line breaks.
    const shown = await pre.evaluate((el) => {
      const selected = () => getSelection().selectAllChildren(el) ?? getSelection().toString();
      const wide = el.scrollWidth - el.clientWidth;
      const wrapped = selected();
      el.style.whiteSpace = "pre";
      const unwrapped = selected();
      el.style.whiteSpace = "";
      getSelection().removeAllRanges();
      return { wide, same: wrapped === unwrapped };
    });
    expect(shown, language).toEqual({ wide: 0, same: true });
    await panel.getByRole("button", { name: "Copy", exact: true }).click();
    await expect.poll(clipboard, { message: language }).toBe(code[key]);
  }
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  await openMore(card.getByText("More check actions", { exact: true }));
  await card.getByRole("button", { name: "Export as code", exact: true }).click();
  const gate = page.locator("#gate-code");
  await expect(gate).toBeVisible();
  expect(await gate.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download gate.py", exact: true }).click();
  const file = await readFile(await (await downloading).path(), "utf8");
  expect(file).toBe(await gate.evaluate((el) => el.textContent));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
});

test("Bulk's Run bar keeps the page end and a focused control clear of it, however tall it grows", async ({ page }) => {
  // A budget too small for the sample rows gives the longest preview, which a 320 px phone wraps beside Run.
  const tight = await startBrowserApp(respond, { budgetUsd: 0.0001 });
  try {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`${tight.base}/workbench`);
    await page.getByRole("tab", { name: "Bulk", exact: true }).click();
    await page.getByRole("button", { name: "Load sample rows", exact: true }).click();
    const bar = page.locator(".bulk-run");
    await expect(bar).toContainText("more than the");
    await expect
      .poll(() =>
        bar.evaluate((el) => {
          const bottom = (target, property) => Number.parseFloat(getComputedStyle(target)[property]);
          const height = el.getBoundingClientRect().height;
          return [
            height > 96, // taller than the clearance the page used to reserve
            bottom(document.documentElement, "scrollPaddingBottom") >= height,
            bottom(document.querySelector(".page"), "paddingBottom") >= height,
          ];
        }),
      )
      .toEqual([true, true, true]);
  } finally {
    await tight.close();
  }
});

test("Copy sits clear of generated code on a desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, "/workbench");
  await page.getByRole("button", { name: "Export code", exact: true }).click();
  const code = page.locator("#export .code");
  await expect(code.locator("pre")).toContainText("TypeSafe");
  const [copy, pre] = [await code.locator(".copy").boundingBox(), await code.locator("pre").boundingBox()];
  expect(copy.y + copy.height).toBeLessThanOrEqual(pre.y); // laid over the code, it hid the first line's end
});

for (const size of [PHONE, { width: 1440, height: 900 }])
  test(`Bulk's retry chooser holds still while rows are ticked, ${size.width}px`, async ({ page }) => {
    await page.setViewportSize(size);
    await open(page, "/workbench");
    await page.getByRole("tab", { name: "Bulk", exact: true }).click();
    await page.locator("#bulk-rows").getByRole("textbox").fill("fail one\nfail two\nRefund my duplicate charge");
    await page.locator("#bulk-run").click();
    const spend = page.locator("#bulk-retry > [aria-live]");
    await expect(spend).toHaveText(/^2 calls · ≤ /);
    const summary = page.locator("#bulk-retry-summary");
    await summary.click();
    // On a desktop, scrolled to the end of the page, a page that gets shorter pulls the rows down the screen.
    const inView = size.width > 900;
    if (inView) await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const top = () => summary.evaluate((el, inView) => el.getBoundingClientRect().top + (inView ? 0 : scrollY), inView);
    const before = await top();
    // Each tick redraws the chooser with a blank spend line until its new preview arrives, about 400 ms later, and
    // the lines beside Retry change length with the selection: none of it may move the rows being ticked.
    const tops = [];
    const tick = async (row, checked, preview) => {
      await page.getByRole("checkbox", { name: `Retry row ${row}` }).setChecked(checked);
      for (let i = 0; i < 12 && !preview.test(await spend.textContent()); i++) {
        tops.push(await top());
        await page.waitForTimeout(50);
      }
      await expect(spend).toHaveText(preview);
      tops.push(await top());
    };
    await tick(2, false, /^1 call · ≤ /);
    await tick(1, false, /^$/); // nothing selected: no preview
    await expect(page.locator("#bulk-retry")).toContainText("Select at least one unanswered row to retry.");
    tops.push(await top());
    await tick(1, true, /^1 call · ≤ /);
    await tick(2, true, /^2 calls · ≤ /);
    expect(tops).toEqual(tops.map(() => before));
  });
