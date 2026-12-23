// Build question cards and Raw JSON editing.
import { shownQuestionIndex } from "./build-authoring.js";
import {
  duplicateChoiceOption,
  duplicateQuestionRow,
  insertEditorCriterion,
  moveEditorEntry,
  moveEditorEntryTo,
  removeBlankEditorCriteria,
  removeEditorQuestion,
  renameEditorQuestion,
  restoreEditorQuestion,
} from "./build-editing.js";
import { parseUniqueJson } from "./build-request.js";
import { h } from "./dom.js";
import { icon } from "./icons.js";
import { copyText, toast } from "./toast.js";
import {
  buildQuestionView,
  navigateBuildQuestion,
  shareAuthoringQuestions,
  visibleBuildQuestions,
} from "./workbench-build-question-tools.js";
import {
  TYPES,
  blankRow,
  carryBuildCheckpointCard,
  fromQuestions,
  markBuildEdited,
  questionEditorError,
  toQuestions,
} from "./workbench-build.js";
import { W } from "./workbench-state.js";
import { render } from "./workbench.js";

export let buildRawText = null;

export function resetBuildRaw() {
  buildRawText = null;
}

export const buildEditState = () =>
  (W.buildEditing ??= { collapsed: new WeakSet(), open: new WeakSet(), deleted: null });

// An edit that replaces a row object keeps its card collapsed, or its More open.
export function carryQuestionView(from, to) {
  const { collapsed, open } = buildEditState();
  for (const set of [collapsed, open]) if (set.has(from)) set.add(to);
}

function deleteBuildQuestion(index) {
  const removed = removeEditorQuestion(W.questions, W.expect, index);
  if (!removed) return;
  W.questions = removed.rows;
  W.expect = removed.expect;
  buildEditState().deleted = removed.undo;
  markBuildEdited();
  render();
}

export function undoBuildQuestion() {
  try {
    const restored = restoreEditorQuestion(W.questions, W.expect, buildEditState().deleted);
    if (!restored) return;
    W.questions = restored.rows;
    W.expect = restored.expect;
    buildEditState().deleted = null;
    markBuildEdited();
    render();
  } catch (e) {
    toast(e.message, "error");
  }
}

function duplicateBuildQuestion(index) {
  const row = duplicateQuestionRow(W.questions[index], W.questions);
  W.questions.splice(index + 1, 0, row);
  markBuildEdited();
  render();
}

function moveBuildQuestionToPosition(index) {
  const entered = window.prompt(`Move question to position (1–${W.questions.length}):`, String(index + 1));
  if (entered === null) return;
  const target = Number(entered) - 1;
  if (!entered.trim() || !Number.isInteger(target) || target < 0 || target >= W.questions.length) {
    return toast("Choose a whole-number position within the current question list.", "error");
  }
  W.questions = moveEditorEntryTo(W.questions, index, target);
  markBuildEdited();
  render();
}

function renameBuildQuestion(index) {
  const requested = window.prompt("New question id (human expectations move with it):", W.questions[index].id);
  if (requested === null) return;
  try {
    const renamed = renameEditorQuestion(W.questions, W.expect, index, requested);
    carryBuildCheckpointCard(W.questions[index], renamed.rows[index]);
    carryQuestionView(W.questions[index], renamed.rows[index]);
    delete renamed.rows[index].pendingRename;
    W.questions = renamed.rows;
    W.expect = renamed.expect;
    markBuildEdited();
    render();
  } catch (e) {
    toast(e.message, "error");
  }
}

function insertBuildQuestion(index, after) {
  W.questions.splice(index + Number(after), 0, blankRow(W.questions[index].type));
  for (const key of Object.keys(buildQuestionView)) if (!/open$/i.test(key)) delete buildQuestionView[key];
  Object.assign(buildQuestionView, { query: "", type: "all" });
  markBuildEdited();
  render();
}

export function discardBuildRaw() {
  if (
    buildRawText === null ||
    !window.confirm("Discard the unapplied Raw JSON edits? The question editor will keep its current questions.")
  )
    return;
  buildRawText = null;
  W.raw = false;
  markBuildEdited();
  render();
}

function editorMoveButtons(entries, index, label, apply, focusKey = null) {
  return [-1, 1].map((direction) => {
    const way = direction < 0 ? "up" : "down";
    const title = `Move ${label} ${way}`;
    return h(
      "button",
      {
        class: "btn sm ghost",
        title,
        "aria-label": title,
        "data-key": focusKey && `${focusKey}-${way}`,
        disabled: index + direction < 0 || index + direction >= entries.length,
        onclick: () => {
          apply(moveEditorEntry(entries, index, direction), direction);
          markBuildEdited();
          render();
        },
      },
      direction < 0 ? "↑" : "↓",
    );
  });
}

export function renderRaw() {
  const error = buildRawText === null ? questionEditorError() : null;
  if (error)
    return h(
      "div",
      { class: "raw stack" },
      h("p", { role: "alert" }, `Fix the editor errors before opening Raw JSON: ${error}`),
      h(
        "button",
        {
          class: "btn sm",
          onclick: () => {
            W.raw = false;
            render();
          },
        },
        "Back to editor",
      ),
    );
  const discard = h(
    "button",
    { class: "btn sm ghost", disabled: buildRawText === null, onclick: discardBuildRaw },
    "Discard Raw edits",
  );
  const area = h(
    "textarea",
    { class: "input", spellcheck: "false", "aria-label": "Questions as JSON" },
    buildRawText ?? JSON.stringify(toQuestions(W.questions), null, 2),
  );
  area.addEventListener("input", () => {
    buildRawText = area.value;
    discard.disabled = false;
    markBuildEdited();
  });
  return h(
    "div",
    { class: "raw stack" },
    area,
    h(
      "div",
      { class: "cluster" },
      h(
        "button",
        {
          class: "btn sm",
          onclick: () => {
            try {
              const rows = fromQuestions(parseUniqueJson(area.value));
              const error = questionEditorError(rows);
              if (error) throw new Error(error);
              W.questions = rows;
              W.buildEditing = null;
              buildRawText = null;
              W.raw = false;
              markBuildEdited();
              render();
            } catch (e) {
              toast(`Invalid JSON: ${e.message}`, "error");
            }
          },
        },
        "Apply",
      ),
      discard,
      h(
        "span",
        { class: "faint text-xs" },
        "Same shape as the API's questions map. Structured instructions and criteria (objects, arrays) are allowed.",
      ),
    ),
  );
}

// A question card's name and what decides its height, for skipOffscreen().
export function questionShape(row) {
  const { collapsed, focusKeys } = buildEditState();
  return `question ${focusKeys.get(row)} ${collapsed.has(row)} ${row.type} ${row[row.type]?.length}`;
}

export function renderQuestionCard(row, i) {
  const editState = buildEditState();
  const collapsed = editState.collapsed.has(row);
  const open = (editState.open ??= new WeakSet());
  const name = row.id || i + 1;
  // Focus keys that follow this card through moves, renames and type changes, so a redraw gives focus back to the
  // same card's control and never to the card that took its place (mount() in dom.js).
  const focusKeys = (editState.focusKeys ??= new WeakMap());
  const newKey = () => Math.random().toString(36).slice(2);
  if (!focusKeys.has(row)) focusKeys.set(row, newKey());
  const questionFocusKey = (control) => `question-${focusKeys.get(row)}-${control}`;
  const edit = (change) => () => {
    change();
    markBuildEdited();
    render();
  };
  const tool = (label, onclick, attrs) => h("button", { class: "btn sm ghost", onclick, ...attrs }, label);
  const field = (value, attrs, change) => {
    const input = h("input", { class: "input", value, ...attrs });
    input.addEventListener("input", () => {
      change(input.value);
      markBuildEdited();
    });
    return input;
  };
  const copyButton = tool(
    "Copy JSON",
    () => {
      if (!String(row.id || "").trim()) return toast("Give this question an id before copying it.", "error");
      const error = questionEditorError([row]);
      if (error) return toast(error, "error");
      copyText(JSON.stringify(toQuestions([row]), null, 2));
    },
    { disabled: !String(row.id || "").trim(), "aria-label": `Copy question ${name} JSON` },
  );
  const idInput = h("input", {
    class: "input mono",
    value: row.pendingRename?.value ?? row.id,
    placeholder: "question_id",
    "aria-label": `Question ${i + 1} id`,
  });
  idInput.addEventListener("input", () => {
    delete row.pendingRename;
    const next = idInput.value.trim();
    if (Object.hasOwn(W.expect || {}, row.id.trim()) || Object.hasOwn(W.expect || {}, next)) {
      try {
        const renamed = renameEditorQuestion(W.questions, W.expect, i, next);
        W.expect = renamed.expect;
        row.id = renamed.rows[i].id;
      } catch (error) {
        // Keep the last valid id and its expectations while the user finishes typing.
        row.pendingRename = { value: idInput.value, error: error.message };
      }
    } else row.id = idInput.value;
    copyButton.disabled = !String(row.id || "").trim();
    markBuildEdited();
  });
  const typeSel = h(
    "select",
    { class: "input", "aria-label": `Question ${i + 1} type`, "data-key": questionFocusKey("type") },
    TYPES.map((t) => h("option", { value: t, selected: row.type === t }, t)),
  );
  typeSel.addEventListener("change", () => {
    row.type = typeSel.value;
    markBuildEdited();
    render();
  });
  const collapse = tool(
    collapsed ? "Expand" : "Collapse",
    () => {
      const state = buildEditState();
      if (collapsed) state.collapsed.delete(row);
      else state.collapsed.add(row);
      render();
    },
    {
      "aria-expanded": String(!collapsed),
      "aria-label": `${collapsed ? "Expand" : "Collapse"} question ${name}`,
      "data-key": questionFocusKey("collapse"),
    },
  );
  const head = h(
    "div",
    { class: "row" },
    idInput,
    typeSel,
    h(
      "div",
      { class: "cluster gap-1" },
      editorMoveButtons(
        W.questions,
        i,
        `question ${name}`,
        (entries) => {
          W.questions = entries;
        },
        questionFocusKey("move"),
      ),
      tool("Duplicate", () => duplicateBuildQuestion(i), { "aria-label": `Duplicate question ${name}` }),
      tool([icon("trash"), "Remove"], () => deleteBuildQuestion(i), { "aria-label": `Remove question ${name}` }),
      collapsed ? collapse : null,
    ),
  );
  if (collapsed)
    return h(
      "div",
      { class: "qcard" },
      head,
      h(
        "p",
        { class: "faint wrap-any" },
        row.instructions
          ? `${row.instructions.slice(0, 160)}${row.instructions.length > 160 ? "…" : ""}`
          : "No instructions yet",
      ),
    );

  const instr = h(
    "textarea",
    {
      class: "input",
      "aria-label": `Instructions for ${row.id || `question ${i + 1}`}`,
      placeholder:
        row.type === "box"
          ? "What to find and in which picture, e.g. the coffee mug in `photo`."
          : "Instructions: the question, as a person would ask it. Refer to state fields with `backticks`.",
    },
    row.instructions,
  );
  instr.addEventListener("input", () => {
    row.instructions = instr.value;
    markBuildEdited();
  });

  const { type } = row;
  let crit;
  if (type === "box") {
    crit = h(
      "p",
      { class: "faint text-xs" },
      "A Box takes no criteria. The answer is the four edges of the target as fractions of the picture's width and height. Needs an image and Jev 1.14+.",
    );
  } else if (type === "noul") {
    crit = h(
      "div",
      { class: "crit" },
      [
        ["yes", "noulYes"],
        ["no", "noulNo"],
      ].map(([answer, key]) =>
        h(
          "div",
          { class: "cr noul" },
          h("span", { class: "k" }, answer),
          field(row[key], { placeholder: `optional: what a ${answer} means` }, (value) => {
            row[key] = value;
          }),
        ),
      ),
    );
  } else {
    const choice = type === "choice";
    const word = choice ? "option" : "level";
    // Each option or level keeps a focus key and its open More as it moves. A Score level is only a string, so these
    // marks sit in a list beside the entries.
    const cards = (editState.entries ??= new WeakMap());
    if (!cards.has(row)) cards.set(row, { choice: [], score: [] });
    const marks = cards.get(row)[type];
    while (marks.length < row[type].length) marks.push({ key: newKey(), open: false });
    crit = h(
      "div",
      { class: "crit" },
      h(
        "p",
        { class: "section-label flush" },
        choice
          ? "Options (key → description, description optional)"
          : "Levels, in order from 0 (moving a level changes its numeric score)",
      ),
      row[type].map((entry, j) => {
        const mark = marks[j];
        const label = `${word} ${choice ? entry[0] || j + 1 : j}`;
        return h(
          "div",
          { class: choice ? "cr" : "cr score" },
          choice
            ? field(entry[0], { class: "input mono", placeholder: "option_key" }, (value) => {
                entry[0] = value;
              })
            : h("span", { class: "lv" }, String(j)),
          choice
            ? field(entry[1], { placeholder: "what this option means" }, (value) => {
                entry[1] = value;
              })
            : field(entry, { placeholder: `level ${j}` }, (value) => {
                row.score[j] = value;
              }),
          h(
            "details",
            {
              class: "more",
              open: mark.open,
              ontoggle: ({ target }) => {
                mark.open = target.open;
              },
            },
            h(
              "summary",
              {
                "aria-label": `More for ${label}`,
                "data-key": `${mark.key}-more`,
                // The toggle event comes a task after the click, and a redraw in between would close the More again.
                onclick: ({ currentTarget }) => {
                  mark.open = !currentTarget.parentElement.open;
                },
              },
              "More",
            ),
            h(
              "div",
              { class: "cluster gap-1" },
              editorMoveButtons(
                row[type],
                j,
                label,
                (entries, direction) => {
                  row[type] = entries;
                  marks.splice(j + direction, 0, ...marks.splice(j, 1));
                },
                mark.key,
              ),
              [false, true].map((after) =>
                tool(
                  after ? "Insert after" : "Insert before",
                  edit(() => {
                    row[type] = insertEditorCriterion(row[type], j, after, type);
                    marks.splice(j + Number(after), 0, { key: newKey(), open: false });
                  }),
                  {
                    "aria-label": `Insert ${word} ${after ? "after" : "before"} ${choice ? entry[0] || j + 1 : j}`,
                    title: choice ? null : "Inserting levels changes later numeric scores",
                  },
                ),
              ),
              tool(
                "Duplicate",
                edit(() => {
                  if (choice) row.choice = duplicateChoiceOption(row.choice, j);
                  else row.score.splice(j + 1, 0, row.score[j]);
                  marks.splice(j + 1, 0, { key: newKey(), open: false });
                }),
                {
                  "aria-label": `Duplicate ${label}`,
                  title: choice ? null : "Insert a copy after this level; later numeric scores move up",
                },
              ),
            ),
          ),
          tool(
            icon("x"),
            edit(() => {
              row[type].splice(j, 1);
              marks.splice(j, 1);
            }),
            { title: `Remove ${word}`, "aria-label": `Remove ${label}` },
          ),
        );
      }),
      h(
        "button",
        { class: "chip", onclick: edit(() => row[type].push(choice ? ["", ""] : "")) },
        icon("plus"),
        `Add ${word}`,
      ),
    );
  }
  const more = h(
    "details",
    {
      class: "more",
      open: open.has(row),
      ontoggle: ({ target }) => {
        if (target.open) open.add(row);
        else open.delete(row);
      },
    },
    h(
      "summary",
      {
        "aria-label": `More for question ${name}`,
        "data-key": questionFocusKey("more"),
        // The toggle event comes a task after the click, and a redraw in between would close the More again.
        onclick: ({ currentTarget }) => {
          if (currentTarget.parentElement.open) open.delete(row);
          else open.add(row);
        },
      },
      "More",
    ),
    h(
      "div",
      { class: "stack" },
      h(
        "div",
        { class: "cluster gap-1" },
        collapse,
        [
          [0, "first"],
          [W.questions.length - 1, "last"],
        ].map(([target, label]) =>
          tool(
            `Move ${label}`,
            edit(() => {
              W.questions = moveEditorEntryTo(W.questions, i, target);
            }),
            { disabled: i === target, "aria-label": `Move question ${name} ${label}` },
          ),
        ),
        tool("Move to position", () => moveBuildQuestionToPosition(i)),
        tool("Insert before", () => insertBuildQuestion(i, false)),
        tool("Insert after", () => insertBuildQuestion(i, true)),
        tool("Rename safely", () => renameBuildQuestion(i)),
        ["choice", "score"].includes(type)
          ? tool(
              "Remove blank criterion rows",
              edit(() => {
                W.questions[i] = removeBlankEditorCriteria(row);
                carryQuestionView(row, W.questions[i]);
              }),
              { title: "Remove empty placeholders only; keep unnamed descriptions and every defined criterion" },
            )
          : null,
      ),
      h(
        "div",
        { class: "cluster gap-1" },
        copyButton,
        tool("Copy id", () => {
          if (buildRawText !== null) return toast("Apply the Raw JSON edits before sharing editor questions.", "error");
          copyText(String(row.id || ""));
        }),
        tool("Copy instructions", () => copyText(row.instructions || "")),
        tool("Copy criteria", () => {
          const normalized = [{ ...row, id: "question" }];
          const error = questionEditorError(normalized);
          if (error) return toast(error, "error");
          const question = Object.values(toQuestions(normalized))[0];
          copyText(JSON.stringify(question.criteria ?? {}, null, 2));
        }),
        tool("Copy question Markdown", () => shareAuthoringQuestions("markdown-copy", i)),
      ),
      h(
        "div",
        { class: "cluster gap-1" },
        ["previous", "next"].map((direction) =>
          tool(`${direction === "previous" ? "Previous" : "Next"} shown question`, () => {
            const target = shownQuestionIndex(W.questions, visibleBuildQuestions(), i, direction);
            if (target < 0) return toast(`No ${direction} shown question.`);
            navigateBuildQuestion(target);
          }),
        ),
        tool("Focus instructions", () => navigateBuildQuestion(i, true)),
      ),
      h(
        "p",
        { class: "cluster faint text-xs" },
        h(
          "span",
          { id: `build-criteria-count-${i}`, "aria-live": "polite" },
          type === "choice"
            ? `${row.choice.filter(([key]) => key.trim()).length} named options`
            : type === "score"
              ? `${row.score.filter((level) => level.trim()).length} defined levels`
              : type === "noul"
                ? `${[row.noulYes, row.noulNo].filter((value) => String(value || "").trim()).length} defined outcomes`
                : "Coordinates only · no criteria",
        ),
        h(
          "span",
          { id: `build-instruction-count-${i}`, "aria-live": "polite" },
          `${Array.from(String(row.instructions || "")).length} instruction characters`,
        ),
      ),
    ),
  );
  return h("div", { class: "qcard" }, head, instr, crit, more);
}
