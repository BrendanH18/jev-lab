import assert from "node:assert/strict";
import { test } from "node:test";
import { testFormSnapshot } from "../../static/js/workbench-state.js";
import { workbenchSource } from "./workbench-source.mjs";

const setBuildBaseline = workbenchSource.match(/function setBuildBaseline\(context\) \{[\s\S]*?\n\}/)[0];
const handler = workbenchSource.match(/async function saveTest\(\) \{[\s\S]*?\n\}/)[0];

test("restoring bounds or clearing an optional check leaves only real edits to discard", () => {
  const form = { saveName: "Refund", saveNotes: "", expect: { refund: { min: 0.2, max: 0.8 } } };
  const saved = testFormSnapshot(form);
  form.expect = { refund: { max: 0.8, min: 0.2 }, urgent: {} };
  assert.equal(testFormSnapshot(form), saved);
  form.expect.refund.min = 0.3;
  assert.notEqual(testFormSnapshot(form), saved);
  const repair = (text) => testFormSnapshot({ ...form, expectRepair: { text } });
  assert.notEqual(repair("{"), repair("{ "));
});

test("a name collision retains the editor and a renamed retry saves the current expectations", async () => {
  // Exercise the page's real submit handler without booting the DOM or making model calls.
  const questions = { urgent: { type: "noul", instructions: "Urgent?" } };
  const state = {
    expect: { urgent: { max: 0.5 }, removed: { min: 0.9 } },
    saveName: "Edited",
    saveNotes: "Keep this note",
    stateText: "Draft state",
    saveOpen: true,
    editingId: null,
    testCatalogRevision: 0,
  };
  const draft = structuredClone(state);
  let saved;
  let failure;
  let renders = 0;
  const api = async (path, body) => {
    assert.equal(path, "/api/workbench/items");
    if (!body) return { items: [] };
    assert.equal(body.id, undefined);
    if (body.name === "Edited") throw new Error("A saved test already uses 'edited'. Choose a different test name.");
    saved = body;
    return { item: { id: "revised-name" } };
  };
  const saveTest = new Function(
    "testFormSnapshot",
    "W",
    "api",
    "toQuestions",
    "parseState",
    "imagesPayload",
    "toast",
    "render",
    "handleTestError",
    "questionEditorError",
    "buildContext",
    "buildResultStale",
    `let buildRawText = null, buildBaseline = null; ${setBuildBaseline}; ${handler}; return saveTest;`,
  )(
    testFormSnapshot,
    state,
    api,
    () => questions,
    (text) => text,
    () => ({}),
    () => {},
    () => {
      renders++;
    },
    (e) => {
      failure = e;
    },
    () => null,
    () => "saved",
    () => false,
  );
  await saveTest();
  assert.match(failure.message, /different test name/);
  assert.deepEqual(state, { ...draft, testSave: null });
  assert.equal(renders, 0);
  state.saveName = "Revised name";
  await saveTest();
  assert.deepEqual(saved.questions, questions);
  assert.deepEqual(saved.expect, { urgent: { max: 0.5 } });
  assert.equal(state.editingId, "revised-name");
});

test("correcting legacy expectations explicitly updates the same test without Build answers", async () => {
  const W = {
    stateText: "Synthetic draft",
    saveName: "Legacy",
    editingId: "legacy",
    editingRevision: "original",
    saveOpen: true,
    testCatalogRevision: 0,
    expect: {},
    expectRepair: { error: "A saved expectation is invalid", text: '{"urgent": {"min": 0.6}}' },
  };
  const requests = [];
  const saveTest = new Function(
    "testFormSnapshot",
    "W",
    "api",
    `let buildRawText = null;
    const toQuestions = () => ({ urgent: { type: "noul", instructions: "Urgent?" } });
    const questionEditorError = () => null;
    const buildContext = () => "context";
    const parseState = (value) => value;
    const imagesPayload = () => ({});
    const toast = () => {};
    const render = () => {};
    const setBuildBaseline = () => {};
    const handleTestError = (error) => { throw error; };
    ${handler}; return saveTest;`,
  )(testFormSnapshot, W, async (path, body) => {
    assert.equal(path, "/api/workbench/items");
    if (!body) return { items: [] };
    requests.push(body);
    return { item: { id: W.editingId, revision: "repaired" } };
  });

  await saveTest();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].id, "legacy");
  assert.equal(requests[0].expected_revision, "original");
  assert.equal(W.editingRevision, "repaired");
  assert.deepEqual(requests[0].expect, { urgent: { min: 0.6 } });
  assert.equal(W.expectRepair, null);
  assert.deepEqual(W.expect, requests[0].expect);
  assert.equal(W.saveOpen, false);
});

test("a Choice question can replace out-of-range bounds authored for a Score question", () => {
  const form = workbenchSource.match(/function renderSaveForm\(\) \{[\s\S]*?\n\}/)[0];
  const defaultExpect = workbenchSource.match(/function defaultExpect\(answer\) \{[\s\S]*?\n\}/)[0];
  const W = {
    expect: { q: { min: 1, max: 2 } },
    result: { answers: { q: { type: "choice", choice: "billing", probabilities: { billing: 0.8, help: 0.2 } } } },
  };
  const h = (tag, attrs, ...children) => ({ tag, attrs, children, addEventListener() {} });
  const nothing = () => {};
  const renderForm = new Function(
    "W",
    "h",
    "icon",
    "saveTest",
    "render",
    `${defaultExpect}; ${form}; return renderSaveForm;`,
  )(W, h, nothing, nothing, nothing);
  function findReset(node) {
    if (!node || typeof node !== "object") return null;
    if (node.tag === "button" && node.children.includes("Use current answer")) return node;
    return (Array.isArray(node) ? node : node.children || []).map(findReset).find(Boolean);
  }
  findReset(renderForm()).attrs.onclick();
  assert.deepEqual(W.expect.q, { choice: "billing" });
});

async function pendingSave({ switched = false } = {}) {
  const W = { stateText: "submitted", expect: {}, questions: [], saveName: "Coffee", buildDocument: 0, saveOpen: true };
  if (switched) {
    W.editingId = "first";
    W.expectRepair = { text: '{"q":{"min":0.5}}' };
  }
  let finish;
  const api = (_path, body) =>
    body
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve({ items: [] });
  const harness = new Function(
    "testFormSnapshot",
    "W",
    "api",
    "toQuestions",
    "parseState",
    "imagesPayload",
    "toast",
    "render",
    "handleTestError",
    "questionEditorError",
    "buildContext",
    "buildResultStale",
    `let buildRawText = null, buildBaseline = null; ${setBuildBaseline}; ${handler};
    return { saveTest, baseline: () => buildBaseline };`,
  )(
    testFormSnapshot,
    W,
    api,
    () => ({ q: { type: "noul", instructions: "Urgent?" } }),
    (v) => v,
    () => ({}),
    () => {},
    () => {},
    (e) => {
      throw e;
    },
    () => null,
    () => W.stateText,
    () => false,
  );
  const pending = harness.saveTest();
  W.stateText = "new unsaved edit";
  if (switched) {
    W.buildDocument++;
    W.editingId = "second";
    W.expectRepair = { text: '{"q":{"max":0.5}}' };
  }
  finish({ item: { id: "coffee" } });
  await pending;
  return { W, baseline: harness.baseline() };
}

test("editing while Save is pending leaves the newer Build request unsaved", async () => {
  const { W, baseline } = await pendingSave();
  assert.equal(baseline, "submitted");
  assert.notEqual(baseline, W.stateText);
});

test("a pending repair does not change the ID, editor or baseline of a different test", async () => {
  const { W, baseline } = await pendingSave({ switched: true });
  assert.equal(W.editingId, "second");
  assert.equal(W.expectRepair.text, '{"q":{"max":0.5}}');
  assert.equal(W.saveOpen, true);
  assert.equal(baseline, null);
});
