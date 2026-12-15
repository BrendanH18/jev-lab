import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installBrowser, makeEvent } from "./chrome-dom.mjs";

test("Play colors the last answer by its reply, before the last-question note", async (t) => {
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

  const turn = (n, reply) => ({
    n,
    text: `Question ${n}?`,
    reply,
    kind: "answer",
    probs: {},
    meta: { latency_ms: 10 },
  });
  const earlier = Array.from({ length: 19 }, (_, i) => turn(i + 1, "Yes"));
  const game = { id: "g", category: "animal", turns: earlier, turns_left: 1, over: false, won: false };
  const last = turn(20, "No. That was your last question.");
  const over = { ...game, turns: [...earlier, last], turns_left: 0, over: true, secret: "owl", traces: [] };
  const reply = (data) => ({ ok: true, status: 200, json: async () => data });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    if (path === "/api/play/new") return reply(game);
    if (path === "/api/play/ask") return reply(over);
    return fetch(path, opts);
  });
  await import("../../static/js/play.js");
  await setImmediate();

  const input = browser.find("#ask-input");
  input.value = "Question 20?";
  input.setCustomValidity = () => {};
  input.reportValidity = () => true;
  input.dispatchEvent(makeEvent("input"));
  browser.button("Ask").click();
  await setImmediate();

  const newest = browser.find("#turns .r");
  assert.equal(newest.textContent, "No. That was your last question.");
  assert.equal(newest.className, "r no");
});
