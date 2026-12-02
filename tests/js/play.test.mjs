import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installBrowser, makeEvent } from "./chrome-dom.mjs";

test("Play offers explicit recovery and retains the conversation when a game disappears", async (t) => {
  const browser = installBrowser({ path: "/play" });
  const doc = browser.document;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  const main = doc.createElement("main");
  for (const id of ["game-status", "board"]) {
    const panel = doc.createElement("div");
    panel.id = id;
    main.append(panel);
  }
  browser.body.append(main);

  const game = { id: "first", category: "animal", turns: [], turns_left: 20, over: false };
  const turn = { n: 1, text: "Is it alive?", reply: "Yes", kind: "answer", probs: {}, meta: { latency_ms: 10 } };
  const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
  const fetch = globalThis.fetch;
  const calls = [];
  let askCount = 0;
  let newCount = 0;
  let failRestart = true;
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    if (!path.startsWith("/api/play/")) return fetch(path, opts);
    calls.push({ path, body: JSON.parse(opts.body) });
    if (path === "/api/play/new") {
      newCount++;
      if (newCount === 1) return reply(game);
      if (failRestart) return reply({ error: "Try again" }, 503);
      return reply({ ...game, id: "second" });
    }
    askCount++;
    if (askCount === 1) return reply({ ...game, turns: [turn], turns_left: 19 });
    if (askCount === 2)
      return reply({ error: "This game is no longer available. Start a new game.", reason: "game_missing" }, 404);
    return reply({ ...game, id: "second" });
  });
  t.mock.method(console, "error", () => {});
  await import("../../static/js/play.js");
  await setImmediate();

  browser.body.focus();
  browser.button("Is it alive?").click();
  await setImmediate();
  assert.equal(browser.find("#turns .r").textContent, "Yes");
  const input = browser.find("#ask-input");
  input.value = "Can it fly?";
  input.setCustomValidity = () => {};
  input.reportValidity = () => true;
  input.dispatchEvent(makeEvent("input"));
  browser.body.focus();
  browser.button("Ask").click();
  await setImmediate();
  assert.ok(!browser.find("#ask-input"), "the unavailable game still has a composer");
  assert.match(browser.find("#board").textContent, /This game is no longer available/);
  assert.match(browser.find("#game-status").textContent, /This game is no longer available/);
  assert.equal(browser.find("#turns .q").textContent, "Is it alive?");
  assert.ok(!browser.button("Give up & reveal"));
  assert.equal(newCount, 1);

  const next = browser.button("New game");
  assert.ok(doc.activeElement === next, "the recovery button should receive focus");
  browser.body.focus();
  next.click();
  await setImmediate();
  assert.match(browser.find("#board").textContent, /This game is no longer available/);
  failRestart = false;
  browser.body.focus();
  browser.button("New game").click();
  await setImmediate();
  assert.ok(doc.activeElement === browser.find("#ask-input"), "the new composer should receive focus");
  assert.equal(doc.activeElement.value, "");
  assert.equal(browser.find("#turns .q"), null);
  assert.equal(askCount, 2);
  browser.button("Is it alive?").click();
  await setImmediate();
  assert.deepEqual(calls.at(-1).body, { id: "second", text: "Is it alive?", expected_turn: 1 });
});
