import { api, handleError } from "./api.js";
import { initChrome } from "./chrome.js";
import { inspect } from "./dialogs.js";
import { $, $$, h, mount } from "./dom.js";
import { pct } from "./format.js";
import { callStats, icon, statusBadge } from "./icons.js";
import { toast } from "./toast.js";
import { documentLines } from "./find-lines.js";

const S = { text: "", queries: [], editing: false, result: null, focus: 0, revision: 0 };
const MAX_Q = 8;

async function boot() {
  initChrome();
  mount("#q-add", icon("plus"), "Add question");
  mount("#search", icon("search"), "Search");
  const sample = await api("/api/find/sample");
  S.text = sample.text;
  S.queries = [...sample.queries];
  renderDoc();
  renderQueries();
  renderResults();
  $("#doc-sample").addEventListener("click", () => {
    S.text = sample.text;
    S.editing = false;
    invalidateResults();
    renderDoc();
  });
  $("#doc-edit").addEventListener("click", toggleEdit);
  $("#q-add").addEventListener("click", () => {
    if (S.queries.length < MAX_Q) {
      S.queries.push("");
      renderQueries(S.queries.length - 1);
    }
  });
  $("#search").addEventListener("click", search);
  window.addEventListener("jev:key", () => {
    keyRevision++;
    if (unauthorizedRevision === S.revision) search();
  });
  search();
}

function toggleEdit() {
  if (S.editing) {
    S.text = $("#doc textarea").value;
  }
  S.editing = !S.editing;
  if (S.editing) invalidateResults();
  renderDoc();
  if (S.editing) $("#doc textarea").focus();
}

function invalidateResults() {
  S.revision++;
  if (!S.result) return;
  S.result = null;
  renderResults();
  if (!S.editing) renderDoc();
}

// Focus one question's result, as clicking its card does: the document highlights its lines.
function focusResult(qi) {
  S.focus = qi;
  for (const [index, card] of $$("#results .result").entries()) {
    card.classList.toggle("selected", index === qi);
    $(".q", card).setAttribute("aria-pressed", String(index === qi));
  }
  renderDoc();
}

function showLine(index) {
  const line = document.getElementById(`ln-${index}`);
  line?.focus({ preventScroll: true });
  line?.scrollIntoView({ block: "center" });
}

// The document's lines: the first 255.
function renderDoc() {
  const ls = documentLines(S.text);
  $("#doc-count").textContent = `${ls.length} lines${ls.length > 255 ? " (first 255 searched)" : ""}`;
  mount("#doc-edit", S.editing ? "Done" : "Edit");
  if (S.editing) {
    const editor = h("textarea", { class: "input", "aria-label": "Document text", spellcheck: "false" }, S.text);
    mount("#doc", h("div", { class: "panel-body" }, editor));
    return;
  }
  const hits = new Map();
  if (S.result) {
    const r = S.result.results[S.focus];
    r?.hits.forEach((hit, i) => hits.set(hit.index, i === 0 ? "hit" : hit.prob >= 0.05 ? "hit2" : ""));
  }
  mount(
    "#doc",
    h(
      "div",
      { class: "doc" },
      ls.slice(0, 255).map((l, i) =>
        h(
          "div",
          {
            class: `ln ${/^Section [A-Z]:/.test(l) ? "head" : ""} ${hits.get(i) || ""}`,
            id: `ln-${i}`,
            tabindex: -1,
          },
          h("span", { class: "id" }, `L${String(i).padStart(3, "0")}`),
          h("span", {}, l),
        ),
      ),
    ),
  );
}

function updateQuestionCount() {
  const count = S.queries.filter((query) => query.trim()).length;
  $("#q-note").textContent = `${count} × 2 questions in one call`;
}

function renderQueries(focusIndex) {
  const rows = S.queries.map((q, i) => {
    const input = h("input", {
      class: "input",
      value: q,
      "aria-label": `Question ${i + 1}`,
      placeholder: "Ask the document something…",
    });
    input.addEventListener("input", () => {
      S.queries[i] = input.value;
      invalidateResults();
      updateQuestionCount();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) search();
    });
    return h(
      "div",
      { class: "query" },
      input,
      h(
        "button",
        {
          class: "btn sm ghost",
          "aria-label": `Remove question ${i + 1}`,
          onclick: () => {
            S.queries.splice(i, 1);
            if (input.value.trim()) invalidateResults();
            renderQueries(Math.min(i, S.queries.length - 1));
          },
        },
        icon("x"),
      ),
    );
  });
  mount("#queries", rows);
  updateQuestionCount();
  const add = $("#q-add");
  add.disabled = S.queries.length >= MAX_Q;
  add.title = add.disabled ? `At most ${MAX_Q} questions per search` : "";
  if (focusIndex !== undefined) ($$("#queries input")[focusIndex] || add).focus();
}

let activeRevision = null;
let queuedRevision = null;
let unauthorizedRevision = null;
let keyRevision = 0;

async function search() {
  const btn = $("#search");
  const queries = S.queries.map((q) => q.trim()).filter(Boolean);
  if (!queries.length) return toast("Add at least one question.");
  if (S.editing) toggleEdit();
  const revision = S.revision;
  if (activeRevision !== null) {
    if (revision !== activeRevision) queuedRevision = revision;
    return;
  }
  activeRevision = revision;
  unauthorizedRevision = null;
  const submittedKey = keyRevision;
  btn.disabled = true;
  mount(btn, h("span", { class: "spin" }), " Searching…");
  try {
    const result = await api("/api/find", { text: S.text, queries });
    if (revision !== S.revision) return;
    S.result = result;
    S.focus = 0;
    renderResults();
    renderDoc();
  } catch (e) {
    if (revision !== S.revision) return;
    if (e.status === 401) {
      // A key can connect either before or after the failed search returns.
      if (submittedKey !== keyRevision) queuedRevision = revision;
      else unauthorizedRevision = revision;
    }
    handleError(e);
  } finally {
    activeRevision = null;
    btn.disabled = false;
    mount(btn, icon("search"), "Search");
    const repeat = queuedRevision === S.revision;
    queuedRevision = null;
    if (repeat) search();
  }
}

function renderResults() {
  const r = S.result;
  if (!r)
    return mount(
      "#results",
      h("div", { class: "empty" }, "Results appear here. One request answers every question at once."),
    );
  mount(
    "#results",
    h(
      "div",
      { class: "panel-head" },
      icon("search"),
      h("h2", {}, `${r.results.length} questions · ${r.lines} lines · 1 request`),
      h("div", { class: "spacer" }),
      callStats(r.meta, () => inspect(r.trace, "Find · one Jev request")),
    ),
    r.results.map((res, qi) => resultCard(res, qi)),
    h(
      "div",
      { class: "panel-body faint", style: { fontSize: "12px" } },
      `The Choice probabilities always sum to 1, so some line ranks first even when nothing answers. The separate “exists” Noul is what tells you whether to trust the top hit: ≥ ${pct(r.thresholds.found)} answered, < ${pct(r.thresholds.absent)} absent, between = partial. Tune those on your own documents.`,
    ),
  );
}

function resultCard(res, qi) {
  return h(
    "div",
    {
      class: `result panel-body${qi === S.focus ? " selected" : ""}`,
      onclick: () => focusResult(qi),
    },
    h(
      "div",
      { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" } },
      h("button", { class: "q", "aria-pressed": String(qi === S.focus) }, `“${res.query}”`),
      h("div", { style: { flex: 1 } }),
      statusBadge(res.verdict),
      h(
        "span",
        { class: "mono faint", style: { fontSize: "12px" }, title: "Noul: does any line answer this?" },
        `exists ${pct(res.exists)}`,
      ),
    ),
    h(
      "div",
      { class: "grid", style: { gap: "2px" } },
      res.hits
        .filter((hit, i) => i === 0 || hit.prob >= 0.01)
        .map((hit, i) =>
          h(
            "button",
            {
              class: `hit${i === 0 ? " top" : ""}`,
              onclick: (e) => {
                e.stopPropagation();
                focusResult(qi);
                showLine(hit.index);
              },
            },
            h(
              "span",
              {},
              h("span", { class: "p" }, pct(hit.prob)),
              h("span", { class: "mini" }, h("i", { style: { width: pct(hit.prob, 1) } })),
            ),
            h(
              "span",
              { class: "txt" },
              h("span", { class: "faint mono", style: { fontSize: "11px", marginRight: "6px" } }, hit.id),
              hit.text,
            ),
          ),
        ),
    ),
  );
}

boot().catch(handleError);
