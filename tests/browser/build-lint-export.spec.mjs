import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openMore, startBrowserApp } from "./app.mjs";

// Check questions and Export code are plain code: neither may reach the model stub.
const GUIDE = "https://docs.typesafe.ai/concepts/how-to-build-with-system-one";
const KEY = "sk-browser-test"; // the fake key tests/browser/serve.py configures

let app;
let calls = 0;
test.beforeAll(async () => {
  app = await startBrowserApp(() => {
    calls++;
    return [500, { detail: { message: "Check questions and Export code need no model call." } }];
  });
});
test.afterAll(async () => {
  await app?.close();
});

async function openBuild(page, draft) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const runs = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/workbench/run") runs.push(request.url());
  });
  await page.goto(`${app.base}/workbench#build`);
  await openMore(page.getByText("Drafts and state tools", { exact: true }));
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Restore Build draft" }).click();
  await (await choosing).setFiles({
    name: "request.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "jev-build-draft", version: 1, images: {}, ...draft })),
  });
  await page.getByRole("button", { name: "Accept Build draft" }).click();
  await expect(page.getByRole("textbox", { name: "Request state" })).toHaveValue(/ticket|message/);
  return { errors, runs };
}

test("Check questions lists problems before advice and checks again after an edit", async ({ page }) => {
  const callsBefore = calls;
  const guidance = "Read the whole message and weigh the tone, the wording and any repeated complaints first.";
  const { errors, runs } = await openBuild(page, {
    state: { ticket: { from: "ava@harbor.example", body: "My bag arrived torn. I want my money back." } },
    questions: {
      // Advice only: 4 + 4 × 15 = 64 words, one question mark, with criteria.
      upset: {
        type: "noul",
        instructions: `Is the customer upset? ${Array(4).fill(guidance).join(" ")}`,
        criteria: { true: "The customer is upset.", false: "The customer is calm." },
      },
      // A problem (the state has no ticket.message) and advice (a Noul without criteria).
      refund: { type: "noul", instructions: "Does `ticket.message` ask for a refund?" },
    },
  });

  await page.getByRole("button", { name: "Check questions", exact: true }).click();
  const panel = page.locator("#lint");
  await expect(panel.getByRole("heading", { name: "Question checks" })).toBeVisible();
  await expect(panel.locator(".panel-head")).toContainText("1 problem");
  await expect(panel.locator(".panel-head")).toContainText("2 advice");
  const findings = panel.locator(".lint-list").first().locator(":scope > li");
  await expect(findings).toHaveCount(3);
  // Problems come first even though their question is second; each finding names its question.
  const expected = [
    ["Problem", "refund", "`ticket.message` is not in the state", "#use-structure-in-the-input-state"],
    ["Advice", "upset", "The instructions run to 64 words", "#use-structure-in-the-questions"],
    ["Advice", "refund", "Say what a yes means and what a no means", "#use-structure-in-the-questions"],
  ];
  for (const [i, [level, question, message, anchor]] of expected.entries()) {
    const finding = findings.nth(i);
    await expect(finding.locator(".badge")).toHaveText(level);
    await expect(finding.locator("code")).toHaveText(question);
    await expect(finding).toContainText(message);
    const why = finding.getByRole("link", { name: "Why: How to build with System One" });
    await expect(why).toHaveAttribute("href", GUIDE + anchor);
  }
  await expect(panel.getByRole("link", { name: "TypeSafe's guide" })).toHaveAttribute("href", GUIDE);

  // An edit closes the now-stale report; checking again shows the problem fixed and the advice kept.
  await page
    .getByRole("textbox", { name: "Instructions for refund", exact: true })
    .fill("Does `ticket.body` ask for a refund?");
  await expect(panel).toHaveCount(0);
  await page.getByRole("button", { name: "Check questions", exact: true }).click();
  await expect(panel.locator(".panel-head")).toContainText("2 advice");
  await expect(panel.locator(".panel-head")).not.toContainText("problem");
  await expect(findings).toHaveCount(2);
  await expect(findings.locator(".badge")).toHaveText(["Advice", "Advice"]);
  await expect(findings.locator("code")).toHaveText(["upset", "refund"]);
  await expect(panel).not.toContainText("ticket.message");

  expect(runs).toEqual([]);
  expect(calls).toBe(callsBefore);
  expect(errors).toEqual([]);
});

test("Export code reads the key from the environment and loads pictures from named files", async ({ page }) => {
  const callsBefore = calls;
  const png = await readFile(new URL("../../static/img/samples/torn-bag.png", import.meta.url));
  const { errors, runs } = await openBuild(page, {
    state: { message: "The bag arrived torn.", photo: "photo1", receipt: "photo2" },
    questions: {
      torn: {
        type: "noul",
        instructions: "Is the bag in `photo` torn?",
        criteria: { true: "The seal or the bag is torn.", false: "The bag is intact." },
      },
    },
    images: { photo1: { sample: "torn-bag" }, photo2: { format: "png", data_base64: png.toString("base64") } },
  });

  const exporting = page.waitForRequest("**/api/workbench/export");
  await page.getByRole("button", { name: "Export code", exact: true }).click();
  // Only picture names reach the export, never their bytes.
  expect((await exporting).postDataJSON().images).toEqual({
    photo1: { sample: "torn-bag" },
    photo2: { format: "png" },
  });
  const panel = page.locator("#export");
  await expect(panel.getByRole("heading", { name: "This request as code" })).toBeVisible();
  const code = panel.locator("pre");
  const snippets = {
    "Python SDK": [
      "client = TypeSafeClient(model='jev-1.14.0')  # reads TYPESAFE_API_KEY from the environment",
      "'photo1': Image(Path('torn-bag.png')),",
      "'photo2': Image(Path('photo2.png')),",
      "result = client.system_one(state, questions, assets=assets,",
    ],
    "JavaScript SDK": [
      "const client = new TypeSafeClient(); // reads TYPESAFE_API_KEY",
      '"photo1": image(await openAsBlob("torn-bag.png")),',
      '"photo2": image(await openAsBlob("photo2.png")),',
      "const result = await client.systemOne({ state, model, questions, assets },",
    ],
    curl: [
      '-H "Authorization: Bearer $TYPESAFE_API_KEY"',
      "-F 'request=<request.json;type=application/json'",
      "-F 'image-0=@torn-bag.png'",
      "-F 'image-1=@photo2.png'",
    ],
  };
  for (const [tab, lines] of Object.entries(snippets)) {
    await panel.getByRole("button", { name: tab, exact: true }).click();
    for (const line of lines) await expect(code).toContainText(line);
    const text = await code.textContent();
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/sk-[\w-]{6,}/);
    if (tab === "curl") expect(text.match(/-F 'image-\d+=@/g)).toHaveLength(2);
  }

  expect(runs).toEqual([]);
  expect(calls).toBe(callsBefore);
  expect(errors).toEqual([]);
});
