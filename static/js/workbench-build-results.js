// Build answers, question check and export output, and saving a test.
import { answerCard } from "./answers.js";
import { api } from "./api.js";
import { $, h } from "./dom.js";
import { pct } from "./format.js";
import { icon, statusBadge } from "./icons.js";
import { photoView } from "./photos.js";
import { copyText, toast } from "./toast.js";
import { buildRawText } from "./workbench-build-editor.js";
import { imageFor } from "./build-box-image.js";
import { imagesPayload } from "./workbench-build-inputs.js";
import {
  buildContext,
  buildResultStale,
  parseState,
  questionEditorError,
  setBuildBaseline,
  toQuestions,
} from "./workbench-build.js";
import { testFormSnapshot, W } from "./workbench-state.js";
import { handleTestError, render } from "./workbench.js";

function defaultExpect(answer) {
  if (answer.type === "choice") return { choice: answer.choice };
  if (answer.type === "box") {
    return {
      box: Object.fromEntries(["left", "top", "right", "bottom"].map((k) => [k, +answer.box[k].toFixed(3)])),
      iou_min: 0.5,
    };
  }
  if (answer.type === "score")
    return { min: Math.max(0, +(answer.score - 0.5).toFixed(2)), max: +(answer.score + 0.5).toFixed(2) };
  return answer.noul >= 0.5 ? { min: 0.5 } : { max: 0.5 };
}

// The answer cards of the latest Run: every answer in response order.
export function renderBuildAnswerCards() {
  const r = W.result;
  if (!r) return [];
  const questions = r.trace.request.questions;
  return Object.entries(r.answers).map(([qid, a]) => answerCard(qid, a, questions[qid]));
}

// The Save as test button's toggle. Expectations default from the answers.
export function openBuildSaveForm() {
  W.saveOpen = !W.saveOpen;
  if (W.saveOpen && !W.expectRepair && !W.editingId && !Object.keys(W.expect).length)
    W.expect = Object.fromEntries(Object.entries(W.result.answers).map(([k, a]) => [k, defaultExpect(a)]));
  render();
  if (W.saveOpen && W.expectRepair) $("#saved-expectations-json")?.focus();
}

// Draw every Box answer on the picture its question points at.
export function renderBoxes() {
  const r = W.result;
  const boxes = Object.entries(r.answers).filter(([, a]) => a.type === "box");
  if (!boxes.length || !r.images?.length) return null;
  const byImage = new Map();
  const unplaced = [];
  for (const [qid, a] of boxes) {
    const img = imageFor(r.trace.request.questions[qid] || {}, r.trace.request.state, r.images);
    if (!img) {
      unplaced.push(qid);
      continue;
    }
    if (!byImage.has(img)) byImage.set(img, []);
    byImage.get(img).push({ box: a.box, label: `${qid} · ${pct(a.confidence)}` });
  }
  return h(
    "div",
    { class: "box-views" },
    [...byImage].map(([img, list]) =>
      photoView(img.url, list, {
        alt: "Image with Box answers",
        caption: `${list.length} Box answer${list.length > 1 ? "s" : ""} on ${img.ref}. A Box always returns edges, so check a presence Noul before trusting one.`,
      }),
    ),
    unplaced.length
      ? h(
          "p",
          { class: "faint", style: { fontSize: "12px" } },
          `Not drawn: ${unplaced.join(", ")}. To place each box, identify a single picture in its instructions by reference or by its backticked state field.`,
        )
      : null,
  );
}

export function renderLint() {
  const { findings, counts, guide, advisory } = W.lint;
  const extra = Array.isArray(advisory?.findings) ? advisory.findings : [];
  const head = (level, n) => (level === "problem" ? `${n} ${n === 1 ? "problem" : "problems"}` : `${n} advice`);
  const finding = (f) =>
    h(
      "li",
      { class: `lint ${f.level}` },
      f.level === "problem"
        ? statusBadge("fail", "Problem")
        : h("span", { class: "badge warning" }, icon("question"), "Advice"),
      h(
        "div",
        {},
        f.question ? h("code", { class: "mono" }, f.question) : h("span", { class: "faint" }, "State"),
        h("div", { class: "muted" }, f.message),
        f.guide
          ? h(
              "a",
              { class: "faint", href: f.guide, target: "_blank", rel: "noopener" },
              "Why: How to build with System One",
            )
          : null,
      ),
    );
  return h(
    "div",
    { class: "panel", id: "lint" },
    h(
      "div",
      { class: "panel-head" },
      h("h2", {}, "Question checks"),
      counts.problem ? h("span", { class: "badge critical" }, icon("alert"), head("problem", counts.problem)) : null,
      counts.advice ? h("span", { class: "badge warning" }, icon("question"), head("advice", counts.advice)) : null,
      h("div", { class: "spacer" }),
      h(
        "button",
        {
          class: "btn sm ghost",
          title: "Close",
          "aria-label": "Close question checks",
          onclick: () => {
            W.lint = null;
            render();
          },
        },
        icon("x"),
      ),
    ),
    h(
      "div",
      { class: "panel-body grid", style: { gap: "8px" } },
      findings.length
        ? h("ul", { class: "lint-list" }, findings.map(finding))
        : h(
            "div",
            { class: "callout good" },
            icon("check"),
            h(
              "div",
              {},
              h("b", {}, extra.length ? "No findings from the built-in checks." : "No findings."),
              h(
                "div",
                { class: "muted" },
                "Checks catch common mistakes, not every one. Run the questions and read the answers.",
              ),
            ),
          ),
      extra.length
        ? [
            h("div", { class: "section-label", style: { margin: "6px 0 0" } }, `Advisory checks · ${extra.length}`),
            h("ul", { class: "lint-list" }, extra.map(finding)),
          ]
        : null,
      h(
        "p",
        { class: "faint", style: { fontSize: "12px" } },
        "Plain code read these questions: no model call, no cost. A problem is almost certainly a mistake; advice is a pattern ",
        h("a", { href: guide, target: "_blank", rel: "noopener" }, "TypeSafe's guide"),
        " recommends against, and may be what you meant. After an edit, press Check questions again.",
      ),
    ),
  );
}

export function renderExport() {
  const tabs = [
    ["python", "Python SDK"],
    ["javascript", "JavaScript SDK"],
    ["curl", "curl"],
  ];
  return h(
    "div",
    { class: "panel", id: "export" },
    h(
      "div",
      { class: "panel-head" },
      icon("code"),
      h("h2", {}, "This request as code"),
      h("div", { class: "spacer" }),
      h(
        "div",
        { class: "tabs" },
        tabs.map(([k, l]) =>
          h(
            "button",
            {
              class: `tab${W.exportTab === k ? " active" : ""}`,
              onclick: () => {
                W.exportTab = k;
                render();
              },
            },
            l,
          ),
        ),
      ),
      h(
        "button",
        {
          class: "btn sm ghost",
          onclick: () => {
            W.exported = null;
            render();
          },
        },
        icon("x"),
      ),
    ),
    h(
      "div",
      { class: "panel-body" },
      h(
        "div",
        { class: "code" },
        h("button", { class: "btn sm copy", onclick: () => copyText(W.exported[W.exportTab]) }, icon("copy"), "Copy"),
        h("pre", {}, W.exported[W.exportTab]),
      ),
      h(
        "p",
        { class: "faint", style: { fontSize: "12px", marginTop: "8px" } },
        W.exportTab === "python"
          ? "pip install typesafe-sdk (Python 3.10+), then set TYPESAFE_API_KEY."
          : W.exportTab === "javascript"
            ? "npm install @typesafe-ai/sdk (Node 20+), then set TYPESAFE_API_KEY."
            : "Set TYPESAFE_API_KEY in your shell first.",
        W.images.length
          ? " The snippet loads each picture from a file named after it; save the pictures beside it first."
          : "",
      ),
    ),
  );
}

export function renderSaveForm() {
  const name = h("input", {
    class: "input",
    value: W.saveName,
    placeholder: "Test name, e.g. “angry refund routes to billing”",
  });
  name.addEventListener("input", () => {
    W.saveName = name.value;
  });
  const notes = h("input", { class: "input", value: W.saveNotes, placeholder: "Notes (optional)" });
  notes.addEventListener("input", () => {
    W.saveNotes = notes.value;
  });
  const repair = W.expectRepair;
  const rows = Object.entries(repair ? {} : W.result.answers).map(([qid, a]) => {
    const unchecked = W.editingId && !Object.keys(W.expect[qid] ?? {}).length;
    if (!unchecked && !Object.hasOwn(W.expect, qid)) W.expect = { ...W.expect, [qid]: defaultExpect(a) };
    const e = W.expect[qid] ?? {};
    const invalidChoiceBounds =
      a.type === "choice" &&
      (["min", "max"].some((key) => Object.hasOwn(e, key) && (!Number.isFinite(e[key]) || e[key] < 0 || e[key] > 1)) ||
        e.min > e.max);
    // The user may have changed the kind since authoring a Choice or Box expectation.
    if (
      unchecked ||
      invalidChoiceBounds ||
      ("box" in e && a.type !== "box") ||
      ("choice" in e && a.type !== "choice") ||
      (a.type === "box" && !e.box)
    ) {
      return h(
        "div",
        { class: "callout" },
        h("code", {}, qid),
        unchecked ? " This answer is unchecked. " : " This expectation needs to match the current question type. ",
        h(
          "button",
          {
            class: "btn sm",
            onclick: () => {
              W.expect = { ...W.expect, [qid]: defaultExpect(a) };
              render();
            },
          },
          "Use current answer",
        ),
      );
    }
    const numField = (key) => {
      const inp = h("input", { class: "input mono", value: e[key] ?? "", placeholder: key });
      inp.addEventListener("input", () => {
        if (inp.value.trim() === "") delete e[key];
        else {
          const number = Number(inp.value);
          e[key] = Number.isFinite(number) ? number : inp.value;
        }
      });
      return inp;
    };
    if (a.type === "choice") {
      const options = Object.keys(a.probabilities);
      const sel = h(
        "select",
        { class: "input" },
        !options.includes(e.choice)
          ? h(
              "option",
              { value: "", selected: true, disabled: true },
              e.choice === undefined ? "Any option" : "Choose an option",
            )
          : null,
        options.map((k) => h("option", { value: k, selected: e.choice === k }, k)),
      );
      sel.addEventListener("change", () => {
        e.choice = sel.value;
      });
      return h(
        "div",
        { class: "exp" },
        h("code", {}, qid),
        h("span", { class: "faint" }, "choice ="),
        sel,
        h("span", {}),
      );
    }
    if (a.type === "box") {
      return h(
        "div",
        { class: "exp" },
        h("code", {}, qid),
        h(
          "span",
          { class: "faint", title: "Overlap with the box saved from this run: 1 is identical, 0 is no overlap" },
          "IoU with this box ≥",
        ),
        numField("iou_min"),
        h("span", {}),
      );
    }
    return h(
      "div",
      { class: "exp" },
      h("code", {}, qid),
      h("span", { class: "faint" }, a.type === "score" ? "score in" : "P(yes) in"),
      numField("min"),
      numField("max"),
    );
  });
  const editor = repair
    ? [
        h("p", { class: "callout" }, repair.error),
        h("textarea", {
          id: "saved-expectations-json",
          class: "input mono",
          rows: 8,
          "aria-label": "Saved expectations JSON",
          value: repair.text,
          oninput: (event) => {
            repair.text = event.target.value;
          },
        }),
      ]
    : h("div", { class: "grid", style: { gap: "6px" } }, rows);
  return h(
    "div",
    { class: "panel pop" },
    h(
      "div",
      { class: "panel-head" },
      icon("save"),
      h("h2", {}, W.editingId ? `Update test “${W.editingId}”` : "Save as a test"),
      h("div", { class: "spacer" }),
      h(
        "button",
        {
          class: "btn sm ghost",
          onclick: () => {
            W.saveOpen = false;
            render();
          },
        },
        icon("x"),
      ),
    ),
    h(
      "div",
      { class: "panel-body grid", style: { gap: "10px" } },
      h(
        "p",
        { class: "muted", style: { fontSize: "12.5px" } },
        repair
          ? "Correct the expectations JSON or remove invalid entries. Save to update this test without running it."
          : "Expectations start from the answers you just got. Edit them to what you believe is correct; the Tests tab re-runs this state live and checks the answers against them.",
      ),
      name,
      notes,
      editor,
      h("div", {}, h("button", { class: "btn primary", onclick: saveTest }, icon("save"), "Save to data/workbench/")),
    ),
  );
}

async function saveTest() {
  if (W.testSave) return;
  const repair = W.expectRepair;
  try {
    if (!repair && W.result && buildResultStale())
      return toast("Run the edited request before saving its expectations as a test.", "error");
    if (buildRawText !== null) return toast("Apply the Raw JSON edits before saving this request.", "error");
    const questions = toQuestions(W.questions);
    const error = questionEditorError();
    if (error) return toast(error, "error");
    const submittedContext = buildContext();
    const submittedDocument = W.buildDocument;
    const repairText = repair?.text;
    const expect = repair
      ? JSON.parse(repairText)
      : Object.fromEntries(
          Object.entries(W.expect).filter(
            ([qid, checks]) => Object.hasOwn(questions, qid) && Object.keys(checks).length,
          ),
        );
    // Capture before awaiting the save. Edits made while it is in flight are still unsaved.
    const submittedForm = testFormSnapshot(W, repair ? expect : W.expect);
    W.testSave = api("/api/workbench/items", {
      id: W.editingId || undefined,
      expected_revision: W.editingId ? (W.editingRevision ?? null) : undefined,
      name: W.saveName,
      notes: W.saveNotes,
      state: parseState(W.stateText),
      questions,
      expect,
      images: imagesPayload(),
    }).then(async ({ item }) => {
      W.testCatalogRevision += 1;
      if (W.buildDocument === submittedDocument) {
        W.editingId = item.id;
        W.editingRevision = item.revision;
        W.testFormBaseline = submittedForm;
        if (!repair || (W.expectRepair === repair && repair.text === repairText)) {
          W.saveOpen = false;
          if (repair) {
            W.expect = expect;
            W.expectRepair = null;
          }
        }
        setBuildBaseline(submittedContext);
      }
      toast(`Saved data/workbench/${item.id}.json`);
      try {
        W.items = (await api("/api/workbench/items")).items;
      } finally {
        render();
      }
    });
    await W.testSave;
  } catch (e) {
    await handleTestError(e, "save");
  } finally {
    W.testSave = null;
  }
}
