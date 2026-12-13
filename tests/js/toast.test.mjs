// toast() in static/js/common.js: a repeated message restarts the toast already shown instead of stacking a copy,
// at most three show at once, the oldest notice leaves before any error, and the newest toast always shows.
// Run with: node --test tests/js/toast.test.mjs
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { loadChrome } from "./chrome-dom.mjs";

const { browser: b, common } = await loadChrome();
const { toast } = common;

// chrome-dom's clearTimeout does nothing; these timers can be cleared, so a restarted toast's old removal never runs.
const timers = new Map();
let nextTimer = 0;
globalThis.setTimeout = (fn, ms) => {
  timers.set(++nextTimer, { fn, ms });
  return nextTimer;
};
globalThis.clearTimeout = (id) => timers.delete(id);
const runTimers = () => {
  const due = [...timers.values()];
  timers.clear();
  for (const timer of due) timer.fn();
};

const host = () => b.document.querySelector(".toast-host");
const shown = () => (host()?.children || []).map((el) => [el.textContent, el.getAttribute("data-kind")]);

beforeEach(() => {
  runTimers();
  assert.deepEqual(shown(), []);
});

test("the same message again keeps one toast and restarts its timer", () => {
  toast("Copied");
  toast("Copied");
  toast("Copied");
  assert.deepEqual(shown(), [["Copied", ""]]);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 3200);
  // The same words as an error are a different toast, announced as an alert.
  toast("Copied", "error");
  assert.deepEqual(shown(), [
    ["Copied", ""],
    ["Copied", "error"],
  ]);
  assert.equal(host().children[1].getAttribute("role"), "alert");
  assert.equal(host().children[0].getAttribute("role"), null);
});

test("at most three toasts show and the oldest notice leaves first", () => {
  toast("Saved one");
  toast("Request failed", "error");
  toast("Saved two");
  toast("Saved three");
  assert.deepEqual(shown(), [
    ["Request failed", "error"],
    ["Saved two", ""],
    ["Saved three", ""],
  ]);
  // The evicted toast's own timer is cleared with it.
  assert.equal(timers.size, 3);
});

test("with only errors shown, the newest notice still shows and the oldest error leaves", () => {
  toast("First error", "error");
  toast("Second error", "error");
  toast("Third error", "error");
  toast("Saved");
  assert.deepEqual(shown(), [
    ["Second error", "error"],
    ["Third error", "error"],
    ["Saved", ""],
  ]);
  assert.deepEqual(
    [...timers.values()].map((timer) => timer.ms),
    [7000, 7000, 3200],
  );
});
