import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { startBrowserApp } from "./app.mjs";

// docs/workbench.md, "Picture rows" and "Pictures in exported gates", followed as a user would on synthetic Harbor
// Coffee Co. damage claims. Every picture is a bundled sample drawing or one drawn here. The loopback stub records each
// request with its headers and file parts, so the spec reads the picture the model would have received.
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SAMPLE_NAMES = ["torn-bag", "intact-bag", "crushed-box", "grinder-ok"];
const sampleFile = (name) => path.join(ROOT, "static/img/samples", `${name}.png`);
const QUESTIONS = {
  damage_visible: { type: "noul", instructions: "Does `photo` show the damage that `customer_note` describes?" },
  damage_box: { type: "box", instructions: "Where in `photo` is the damage that `customer_note` describes?" },
};
const BOX_NEEDS_PICTURES = (row) =>
  `Box questions need a picture on every row: row ${row} has no _image. Add pictures, or remove the Box questions.`;

// The guide's own example row, read from the guide so the row it documents is the row that runs.
const GUIDE = readFileSync(path.join(ROOT, "docs/workbench.md"), "utf8");
const GUIDE_LINE = /#### Picture rows\n[\s\S]*?```json\n(.+)\n```/.exec(GUIDE)[1];
const GUIDE_ROW = JSON.parse(GUIDE_LINE);

// One row per claim: its picture (a sample's name, or `upload` for one of the two pictures added with Add pictures),
// the customer's note, the damage_visible label and the stub's P(yes) for it, the damage_box label, and the stub's Box
// answer as `overlap` with its confidence. A Box answer is the top `overlap` of its label: the same left, top and
// right edges with `overlap` of the height. The answer lies inside the label, so their intersection is the answer,
// their union is the label, and the IoU is `overlap` itself. Rows without visible damage have no Box label.
const GUIDE_BOX = GUIDE_ROW._expect.damage_box;
const WHOLE = { left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 };
const PLAN = [
  { image: "torn-bag", note: GUIDE_ROW.customer_note, visible: true, yes: 0.97, label: GUIDE_BOX, overlap: 0.51 },
  {
    image: "crushed-box",
    note: "One corner of the shipping box was crushed.",
    visible: true,
    yes: 0.95,
    label: { left: 0.1, top: 0.5, right: 0.5, bottom: 0.9 },
    overlap: 0.49,
  },
  { image: "intact-bag", note: "The seal was open when the bag arrived.", visible: false, yes: 0.04 },
  { image: "grinder-ok", note: "The grinder hopper came cracked.", visible: false, yes: 0.35 },
  {
    upload: 0,
    note: "Photo from my phone: the tin's lid is dented.",
    visible: true,
    yes: 0.93,
    label: { left: 0.3, top: 0.2, right: 0.8, bottom: 0.7 },
    overlap: 0.9,
  },
  {
    upload: 1,
    note: "The pouch split along its side seam.",
    visible: true,
    yes: 0.91,
    label: { left: 0.2, top: 0.3, right: 0.6, bottom: 0.8 },
    overlap: 0.2,
  },
  {
    image: "torn-bag",
    note: "Beans spilled from a tear near the top of the bag.",
    visible: true,
    yes: 0.96,
    label: GUIDE_BOX,
    overlap: 0.5,
  },
];
const BOX_CONFIDENCE = [0.9, 0.85, 0.2, 0.1, 0.7, 0.4, 0.6];
for (const [i, plan] of PLAN.entries()) {
  const { label, overlap } = plan;
  plan.confidence = BOX_CONFIDENCE[i];
  plan.box = label ? { ...label, bottom: label.top + (label.bottom - label.top) * overlap } : WHOLE;
}
// Rows the exported gate routes that Bulk never ran. The stub has no Box answer for the second one.
const GATE_ONLY = [
  { note: "The same pouch, photographed again from the other side.", yes: 0.9, box: WHOLE, confidence: 0.05 },
  { note: "A second photo of the same torn bag.", yes: 0.98, box: null },
];
const byNote = new Map([...PLAN, ...GATE_ONLY].map((plan) => [plan.note, plan]));

// What Calibrate should show for damage_box, worked by hand from the rule in the guide (right at IoU ≥ 0.5):
//   overlaps 0.51, 0.49, 0.90, 0.20 and 0.50 → right, wrong, right, wrong, right → 3 of 5 right
//   mean overlap (0.51 + 0.49 + 0.90 + 0.20 + 0.50) / 5 = 0.52
//   Box confidence ≥ 0.65 automates the 0.90, 0.85 and 0.70 rows (right, wrong, right) of the 5 labeled rows
const BOX_LABELED = 5;
const BOX_RIGHT = 3;
const MEAN_OVERLAP = "0.52";
const BOX_THRESHOLD = 0.65;
const BOX_AUTOMATED = { rows: 3, right: 2 };

// The 95% Wilson score interval, shown as the panels show it: "60% 23%–88%".
const Z = 1.959964;
const pct = (p, digits = 0) => `${(p * 100).toFixed(digits)}%`;
function wilson(correct, n) {
  const p = correct / n;
  const centre = p + (Z * Z) / (2 * n);
  const spread = Z * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n));
  const denom = 1 + (Z * Z) / n;
  return [correct === 0 ? 0 : Math.max(0, (centre - spread) / denom), correct === n ? 1 : (centre + spread) / denom];
}
const withCI = (value, correct, n) =>
  `${value} ${wilson(correct, n)
    .map((v) => pct(v))
    .join("–")}`;

const sha16 = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 16);
// A JPEG's width and height, from its frame header (SOF0 to SOF2).
function jpegSize(bytes) {
  for (let i = 2; i + 9 < bytes.length; i += 2 + bytes.readUInt16BE(i + 2)) {
    if (bytes[i] !== 0xff) break;
    if (bytes[i + 1] >= 0xc0 && bytes[i + 1] <= 0xc2)
      return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) };
  }
  throw new Error("No JPEG frame header");
}
// A drawing of the given size, encoded by the browser: the file a user would choose under Add pictures.
async function drawn(page, width, height, type) {
  const base64 = await page.evaluate(
    ([w, h, mime]) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#d9c7a8";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#5b3a1e";
      ctx.fillRect(w * 0.3, h * 0.2, w * 0.5, h * 0.5);
      return canvas.toDataURL(mime).split(",")[1];
    },
    [width, height, type],
  );
  return Buffer.from(base64, "base64");
}

const calls = [];
let app;

// Run Python in the locked environment against the loopback stub, from `cwd`: an exported gate reads its pictures from
// the working directory.
function python(args, input, cwd) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "uv",
      ["run", "--project", ROOT, "--offline", "--locked", "python", ...args],
      {
        cwd,
        env: {
          ...process.env,
          TYPESAFE_API_KEY: "sk-browser-test",
          TYPESAFE_BASE_URL: app.stubUrl,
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
  app = await startBrowserApp((request, { headers, parts }) => {
    calls.push({ request, headers, parts });
    const plan = byNote.get(request.state?.customer_note);
    if (!plan) return [500, { detail: { message: "The stub has no answer planned for this row" } }];
    const answers = {};
    if (request.questions.damage_visible) answers.damage_visible = { type: "noul", noul: plan.yes };
    if (request.questions.damage_box && plan.box)
      answers.damage_box = { type: "box", box: plan.box, confidence: plan.confidence };
    return [200, { model: "jev-1.14.0", answers, usage: { input_tokens: 100, output_tokens: 6 } }];
  });
});

test.afterAll(async () => {
  await app?.close();
});

// The page with both questions in Build, on the Bulk tab. Dialogs are accepted and their messages kept.
async function openBulk(page) {
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return dialog.accept();
  });
  await page.goto(`${app.base}/workbench#build`);
  await page.getByRole("button", { name: "Raw JSON", exact: true }).click();
  await page.getByRole("textbox", { name: "Questions as JSON" }).fill(JSON.stringify(QUESTIONS));
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await page.getByRole("tab", { name: "Bulk", exact: true }).click();
  const rowsPanel = page.locator("#bulk-rows");
  return { dialogs, rowsPanel, rowsBox: rowsPanel.getByRole("textbox"), run: page.locator("#bulk-run") };
}

test("Bulk refuses a picture row with its own photo field, and a Box question on a row without a picture", async ({
  page,
}) => {
  const { dialogs, rowsBox, run } = await openBulk(page);
  const start = calls.length;
  const alert = (text) => page.getByRole("alert").filter({ hasText: text });
  const spendLine = page.getByText(/^\d+ calls? · ≤ \$/);

  await test.step("_image names a bundled sample or a picture added with Add pictures", async () => {
    await rowsBox.fill(JSON.stringify({ customer_note: "The kettle arrived dented.", _image: "dented-kettle" }));
    await run.click();
    await expect(
      alert(
        `Row 1: _image must name a sample picture (${SAMPLE_NAMES.join(", ")}) or a picture saved with Add pictures`,
      ),
    ).toBeVisible();
  });

  await test.step("A picture row cannot also have its own photo field", async () => {
    await rowsBox.fill(JSON.stringify({ ...GUIDE_ROW, photo: "front of the bag" }));
    await run.click();
    await expect(alert("Row 1: a row with _image cannot also have its own 'photo' field")).toBeVisible();
  });

  await test.step("A Box question needs a picture on every row to run or to be saved with a dataset", async () => {
    await rowsBox.fill(GUIDE_LINE);
    await expect(spendLine).toHaveText(/^1 call · ≤ \$/);
    await rowsBox.fill(`${GUIDE_LINE}\n${JSON.stringify({ customer_note: "No photo attached." })}`);
    // A run that cannot be estimated shows no spend line.
    await expect(spendLine).toHaveCount(0);

    await page.getByRole("textbox", { name: "Dataset name" }).fill("Unsaved damage photos");
    await page.getByRole("button", { name: "Save rows and labels" }).click();
    await expect(alert(BOX_NEEDS_PICTURES(2))).toHaveCount(1);
    await expect(page.locator('[data-dataset-id="unsaved-damage-photos"]')).toHaveCount(0);
    const savedFiles = await readdir(path.join(app.workbenchDir, "datasets")).catch(() => []);
    expect(savedFiles).not.toContain("unsaved-damage-photos.json");

    // The run asks first, twice. The input check found the bare row, which has no picture for the Box and no `photo`
    // for either question, and the spend preview could not be made.
    const [refused] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/workbench/bulk")),
      run.click(),
    ]);
    expect(refused.status()).toBe(400);
    expect(dialogs).toEqual([
      expect.stringContaining("Bulk input checks found 3 issues."),
      expect.stringContaining(`The spend preview failed (${BOX_NEEDS_PICTURES(2)})`),
    ]);
    await expect(alert(BOX_NEEDS_PICTURES(2)).last()).toBeVisible();
    await expect(page.locator("#bulk-table")).toHaveCount(0);
  });

  expect(calls).toHaveLength(start);
});

test("Picture rows reach the model as photo assets, a Box is scored by its overlap, and the exported gate loads the same pictures", async ({
  page,
}, testInfo) => {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const { dialogs, rowsPanel, rowsBox, run } = await openBulk(page);
  const start = calls.length;
  const imagesDir = path.join(app.workbenchDir, "images");
  const names = []; // the two uploaded pictures' names, in upload order
  const imageOf = (plan) => plan.image ?? names[plan.upload];
  const pictureFile = (name) => (SAMPLE_NAMES.includes(name) ? sampleFile(name) : path.join(imagesDir, name));

  expect(GUIDE_ROW).toEqual({
    customer_note: expect.any(String),
    _image: "torn-bag",
    _expect: {
      damage_visible: true,
      damage_box: {
        left: expect.any(Number),
        top: expect.any(Number),
        right: expect.any(Number),
        bottom: expect.any(Number),
      },
    },
  });

  await test.step("Add pictures resizes each upload, stores it by a hash of its bytes and adds a row for it", async () => {
    // The four bundled samples first, one row each, the guide's row among them.
    const samples = PLAN.slice(0, 4);
    expect(samples.map((plan) => plan.image).sort()).toEqual([...SAMPLE_NAMES].sort());
    const sampleLines = samples.map((plan, i) =>
      i === 0 ? GUIDE_LINE : JSON.stringify({ customer_note: plan.note, _image: plan.image }),
    );
    await rowsBox.fill(sampleLines.join("\n"));
    await expect(page.getByRole("heading", { name: "Rows · 4", exact: true })).toBeVisible();

    // One side over the 1568-pixel limit and one under the 280-pixel limit.
    const large = await drawn(page, 2000, 1000, "image/png");
    const small = await drawn(page, 300, 200, "image/jpeg");
    const choosing = page.waitForEvent("filechooser");
    await rowsPanel.getByRole("button", { name: "Add pictures", exact: true }).click();
    await (await choosing).setFiles([
      { name: "dented-tin.png", mimeType: "image/png", buffer: large },
      { name: "split-pouch.jpg", mimeType: "image/jpeg", buffer: small },
    ]);
    await expect(page.getByText("Added 2 picture rows. Saved under data/workbench/images.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Rows · 6", exact: true })).toBeVisible();

    const lines = (await rowsBox.inputValue()).split("\n");
    expect(lines.slice(0, 4)).toEqual(sampleLines);
    const added = lines.slice(4).map((line) => JSON.parse(line));
    expect(added).toEqual([
      { note: "", _image: expect.stringMatching(/^[0-9a-f]{16}\.jpg$/) },
      { note: "", _image: expect.stringMatching(/^[0-9a-f]{16}\.jpg$/) },
    ]);
    names.push(...added.map((row) => row._image));
    expect((await readdir(imagesDir)).sort()).toEqual([...names].sort());
    const stored = await Promise.all(names.map((name) => readFile(path.join(imagesDir, name))));
    expect(stored.map((bytes) => `${sha16(bytes)}.jpg`)).toEqual(names);
    expect(stored.map(jpegSize)).toEqual([
      { width: 1568, height: 784 },
      { width: 420, height: 280 },
    ]);
    expect(calls).toHaveLength(start);
  });

  await test.step("Each row's picture is sent as an image asset that the state names under photo", async () => {
    // Label every row, the new picture rows included, as a user would in the rows box.
    await rowsBox.fill(
      PLAN.map((plan, i) => {
        if (i === 0) return GUIDE_LINE;
        const labels = { damage_visible: plan.visible, ...(plan.label ? { damage_box: plan.label } : {}) };
        return JSON.stringify({ customer_note: plan.note, _image: imageOf(plan), _expect: labels });
      }).join("\n"),
    );
    await expect(page.getByText(/^7 calls · ≤ \$/)).toBeVisible();
    await run.click();
    await expect.poll(() => calls.length - start).toBe(PLAN.length);
    const table = page.locator("#bulk-table");
    await expect(table.getByRole("heading", { name: "7 of 7 rows", exact: true })).toBeVisible();
    expect(dialogs).toEqual([]);

    const sent = new Map(calls.slice(start).map((call) => [call.request.state.customer_note, call]));
    expect(sent.size).toBe(PLAN.length);
    for (const plan of PLAN) {
      const name = imageOf(plan);
      const { request, headers, parts } = sent.get(plan.note);
      const refs = Object.keys(request.assets);
      expect(refs).toHaveLength(1);
      expect(request.state).toEqual({ customer_note: plan.note, photo: refs[0] });
      expect(request.assets[refs[0]].type).toBe("image");
      expect(Object.keys(parts)).toEqual([request.assets[refs[0]].part]);
      const [part] = Object.values(parts);
      expect(part.type).toBe(plan.image ? "image/png" : "image/jpeg");
      expect(part.bytes.equals(await readFile(pictureFile(name))), `${name} is sent as it is stored`).toBe(true);
      expect(headers["typesafe-danger-zone-images"]).toBe("true");
      // Neither the row's _image, its picture's name nor its labels reach the model as text.
      const text = JSON.stringify(request);
      for (const hidden of ["_image", name, "_expect"]) expect(text).not.toContain(hidden);
    }

    // The results table shows each row's picture and its Box answer with the Box's confidence.
    const rows = table.locator("tbody tr");
    await expect(rows).toHaveCount(PLAN.length);
    for (const [i, plan] of PLAN.entries())
      await expect(rows.nth(i).getByRole("img", { name: imageOf(plan), exact: true })).toBeVisible();
    await expect(rows.nth(4).getByRole("img", { name: names[0], exact: true })).toHaveJSProperty("naturalWidth", 1568);
    await expect(rows.nth(4).getByText("0.30 0.20 0.80 0.65", { exact: true })).toBeVisible();
    await expect(rows.nth(4).getByText("70%", { exact: true })).toBeVisible();
  });

  await test.step("A dataset with a Box question saves once every row has a picture", async () => {
    await page.getByRole("textbox", { name: "Dataset name" }).fill("Damage photos");
    await page.getByRole("button", { name: "Save rows and labels" }).click();
    await expect(page.locator('[data-dataset-id="damage-photos"]').getByText("loaded", { exact: true })).toBeVisible();
    const saved = JSON.parse(await readFile(path.join(app.workbenchDir, "datasets", "damage-photos.json"), "utf8"));
    expect(saved.questions.damage_box.type).toBe("box");
    // The dataset keeps each picture's name, and the pictures stay in images/.
    expect(saved.rows.map((row) => row._image)).toEqual(PLAN.map(imageOf));
    expect(JSON.stringify(saved)).not.toContain("base64");
  });

  await test.step("Calibrate counts a Box right at IoU ≥ 0.5 and shows the mean overlap", async () => {
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    const cal = page.locator("#calibrate");
    await expect(cal.getByRole("heading", { name: "Calibrate", exact: true })).toBeVisible();
    const stat = (scope, key) =>
      scope
        .locator(".stat")
        .filter({ hasText: new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) })
        .locator("b");
    const question = cal.getByRole("combobox", { name: "Question to calibrate" });

    // The Noul beside it has a confusion matrix, costs and a check on unseen rows; the Box has none of them.
    const unseen = cal.getByRole("button", { name: "Check on unseen rows", exact: true });
    const cost = cal.getByRole("heading", { name: /^Cost at / });
    await question.selectOption("damage_visible");
    await expect(stat(cal, "labeled")).toHaveText("7 rows");
    await expect(cal.locator("table.confusion")).toHaveCount(1);
    await expect(unseen).toBeVisible();
    await expect(cost).toBeVisible();

    await question.selectOption("damage_box");
    await expect(stat(cal, "labeled")).toHaveText(`${BOX_LABELED} rows`);
    await expect(stat(cal, "accuracy, every row")).toHaveText(
      withCI(pct(BOX_RIGHT / BOX_LABELED), BOX_RIGHT, BOX_LABELED),
    );
    await expect(stat(cal, "mean overlap with the label (IoU)")).toHaveText(MEAN_OVERLAP);
    await expect(stat(cal, "counts as right at")).toHaveText("IoU ≥ 0.5");
    await expect(cal.locator("table.confusion")).toHaveCount(0);
    await expect(unseen).toHaveCount(0);
    await expect(cost).toHaveCount(0);
    await expect(cal.getByRole("columnheader", { name: "average stated", exact: true })).toBeVisible();
    await expect(
      cal.getByText(
        "Right means the answer's box overlaps the labeled box with an IoU of at least 0.5. A Box has no options, so the gate reads its confidence either way.",
      ),
    ).toBeVisible();
    await expect(cal.getByText("2 answered rows have no label for “damage_box” and are not scored.")).toBeVisible();

    // Each labeled row is right or wrong by its overlap alone; an overlap of exactly 0.5 is right.
    const rows = page.locator("#bulk-table tbody tr");
    for (const [i, plan] of PLAN.entries()) {
      const verdict = rows.nth(i).getByText(/^(Right|Wrong)$/);
      if (plan.label) await expect(verdict).toHaveText(plan.overlap >= 0.5 ? "Right" : "Wrong");
      else await expect(verdict).toHaveCount(0);
    }

    // The gate reads the Box's confidence under either signal.
    const signal = cal.getByRole("combobox", { name: "Signal to gate on" });
    for (const [reading, name] of [
      ["confidence", "Minimum confidence to act automatically"],
      ["top_probability", "Minimum top probability to act automatically"],
    ]) {
      await signal.selectOption(reading);
      await cal.getByRole("slider", { name, exact: true }).fill(String(BOX_THRESHOLD));
      const { rows: automated, right } = BOX_AUTOMATED;
      await expect(stat(cal.locator("#cal-stats"), "automated")).toHaveText(
        `${automated} of ${BOX_LABELED} · ${pct(automated / BOX_LABELED)}`,
      );
      await expect(stat(cal, "accuracy when automated")).toHaveText(
        withCI(pct(right / automated, 1), right, automated),
      );
      await expect(stat(cal, "wrong but automated")).toHaveText(String(automated - right));
      await expect(stat(cal, "sent to review")).toHaveText(String(BOX_LABELED - automated));
    }
    await signal.selectOption("confidence");
    expect(calls).toHaveLength(start + PLAN.length);
  });

  const gateDir = testInfo.outputPath("gate");
  const gatePath = path.join(gateDir, "gate.py");
  await test.step("Export as a module writes a gate without pictures or answers", async () => {
    const policy = page.locator("#policy");
    // Policy gates the Noul. A Box is never gated.
    await expect(policy.getByRole("checkbox", { name: "damage_visible noul", exact: true })).toBeChecked();
    await expect(policy.getByRole("checkbox", { name: /damage_box/ })).toHaveCount(0);
    await policy.getByRole("slider", { name: "Minimum confidence for damage_visible", exact: true }).fill("0.8");
    const [exported] = await Promise.all([
      page.waitForRequest("**/api/workbench/gate/export"),
      policy.getByRole("button", { name: "Export as a module", exact: true }).click(),
    ]);
    const body = exported.postDataJSON();
    expect(body.gates).toEqual({ damage_visible: 0.8 });
    expect(Object.keys(body).filter((key) => !["questions", "gates", "signal", "model"].includes(key))).toEqual([]);

    const panel = page.locator("#gate-export");
    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: "Download gate.py", exact: true }).click();
    await mkdir(gateDir, { recursive: true });
    await (await download).saveAs(gatePath);
    const python = await readFile(gatePath, "utf8");
    await panel.getByRole("button", { name: "JavaScript", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Download gate.mjs", exact: true })).toBeVisible();
    const javascript = await page.locator("#gate-code").textContent();

    for (const source of [python, javascript]) {
      expect(source).toContain("damage_box");
      expect(source).toContain("TypeSafe-Danger-Zone-Images");
      // No picture bytes: no run of base64 or hex long enough to hold one, and no uploaded picture's name.
      expect(source).not.toMatch(/[A-Za-z0-9+/]{120,}/);
      for (const name of names) expect(source).not.toContain(name);
      // No rows, labels or answers from the run.
      for (const plan of PLAN) expect(source).not.toContain(plan.note);
      expect(source).not.toContain(String(PLAN[0].box.bottom));
      expect(source).not.toContain(String(PLAN[0].yes));
      expect(source).not.toContain(JSON.stringify(GUIDE_ROW._expect.damage_box.left));
    }
    // gate.mjs needs @typesafe-ai/sdk, which this project does not install, so its picture rules are read here.
    expect(javascript).toContain('export async function decide(state, client, imageDir = ".")');
    expect(javascript).toContain('if (Object.hasOwn(state, "photo")) throw new Error(');
    expect(javascript).toContain("state.photo = ref;");
    expect(calls).toHaveLength(start + PLAN.length);
  });

  await test.step("The exported gate loads _image from the working directory and returns Box coordinates", async () => {
    // Copy the pictures beside the gate, as the guide says: samples as <name>.png, uploads under their own names.
    // intact-bag.png and the second upload stay behind for the steps below.
    for (const name of ["torn-bag", "crushed-box", "grinder-ok", names[0]])
      await copyFile(pictureFile(name), path.join(gateDir, SAMPLE_NAMES.includes(name) ? `${name}.png` : name));
    const routed = [PLAN[0], PLAN[1], PLAN[4], PLAN[3], GATE_ONLY[1]];
    const rows = [
      GUIDE_ROW, // with its _expect labels, which the gate drops
      { customer_note: PLAN[1].note, _image: "crushed-box", _test: true },
      { customer_note: PLAN[4].note, _image: names[0] },
      { customer_note: PLAN[3].note, _image: "grinder-ok" },
      { customer_note: GATE_ONLY[1].note, _image: "torn-bag" },
    ];
    const before = calls.length;
    const result = await python(["gate.py"], `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, gateDir);
    expect(result.code, result.stderr).toBe(0);
    const decisions = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // Only the Noul's threshold routes a row: P(yes) 0.35 is held, and no Box answer or confidence changes a route.
    expect(decisions).toMatchObject([
      { route: "auto", held: [], answers: { damage_visible: true, damage_box: PLAN[0].box } },
      { route: "auto", held: [], answers: { damage_visible: true, damage_box: PLAN[1].box } },
      { route: "auto", held: [], answers: { damage_visible: true, damage_box: PLAN[4].box } },
      { route: "review", held: ["damage_visible"], answers: { damage_visible: false, damage_box: WHOLE } },
      { route: "auto", held: [], answers: { damage_visible: true, damage_box: null } },
    ]);
    // The printed decision keeps the row's _image, without its labels or test marker.
    expect(decisions.map((decision) => decision.row)).toEqual(rows.map(({ _expect, _test, ...row }) => row));

    const sent = calls.slice(before);
    expect(sent).toHaveLength(rows.length);
    for (const [i, { request, headers, parts }] of sent.entries()) {
      const refs = Object.keys(request.assets);
      expect(refs).toHaveLength(1);
      expect(request.state).toEqual({ customer_note: routed[i].note, photo: refs[0] });
      const [part] = Object.values(parts);
      expect(part.bytes.equals(await readFile(pictureFile(rows[i]._image)))).toBe(true);
      expect(headers["typesafe-danger-zone-images"]).toBe("true");
      const text = JSON.stringify(request);
      for (const hidden of ["_image", rows[i]._image, "_expect", "_test"]) expect(text).not.toContain(hidden);
    }
    // The gate names a picture as Bulk does, so the same row sends the same state from either.
    const fromBulk = calls.slice(start, start + PLAN.length).map((call) => call.request.state);
    expect(fromBulk).toContainEqual(sent[0].request.state);
  });

  await test.step("A library call reads pictures from another directory", async () => {
    await mkdir(path.join(gateDir, "photos"));
    await copyFile(pictureFile(names[1]), path.join(gateDir, "photos", names[1]));
    const row = { customer_note: GATE_ONLY[0].note, _image: names[1] };
    const script = [
      "import json, sys",
      "from typesafe_sdk import TypeSafeClient",
      "import gate",
      "client = TypeSafeClient(model=gate.MODEL)",
      'print(json.dumps(gate.decide(json.load(sys.stdin), client, image_dir="photos")))',
    ].join("\n");
    const before = calls.length;
    const result = await python(["-c", script], JSON.stringify(row), gateDir);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      route: "auto",
      answers: { damage_visible: true, damage_box: WHOLE },
    });
    expect(calls).toHaveLength(before + 1);
    const [part] = Object.values(calls.at(-1).parts);
    expect(part.bytes.equals(await readFile(pictureFile(names[1])))).toBe(true);
  });

  await test.step("A bad picture row fails before any request", async () => {
    const before = calls.length;
    const cases = [
      // Only sample names and saved picture filenames are accepted, never a path.
      [{ _image: "../gate/torn-bag" }, "_image must name a sample picture or a saved Workbench picture filename."],
      [{ _image: `photos/${names[1]}` }, "_image must name a sample picture or a saved Workbench picture filename."],
      // intact-bag.png and the second upload were not copied into the working directory.
      [{ _image: "intact-bag" }, "Missing picture file: intact-bag.png. Copy it into image_dir first."],
      [{ _image: names[1] }, `Missing picture file: ${names[1]}. Copy it into image_dir first.`],
      [{ _image: "torn-bag", photo: "front of the bag" }, "A picture row cannot also have its own photo field."],
      // The gate asks a Box question, so every row needs a picture.
      [{}, "Box questions need a picture row with _image."],
    ];
    for (const [fields, message] of cases) {
      const row = JSON.stringify({ customer_note: PLAN[0].note, ...fields });
      const result = await python(["gate.py"], `${row}\n`, gateDir);
      expect(result.code, `${row}\n${result.stdout}`).toBe(1);
      expect(result.stderr).toContain(`ValueError: ${message}`);
      expect(result.stdout).toBe("");
    }
    expect(calls).toHaveLength(before);
  });

  expect(pageErrors).toEqual([]);
});
