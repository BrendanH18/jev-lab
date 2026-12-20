// The request inspector (static/js/inspector.js): colored JSON from text nodes, and Open in Workbench.
// Run with: node --test tests/js/inspector.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { startChrome } from "./chrome-dom.mjs";

const { browser: b, dialogs } = await startChrome({ path: "/shield" });

const QUESTIONS = { cold: { type: "noul", instructions: "Did it arrive cold?" } };
const trace = (request) => ({
  request: { model: "jev-1.14.0", state: { text: "Cold latte" }, questions: QUESTIONS, ...request },
  response: { answers: { cold: { type: "noul", noul: 0.93 } } },
  meta: { model: "jev-1.14.0", question_count: 1, latency_ms: 412, input_tokens: 96, cost_usd: 0.0000384 },
});
async function inspect(...args) {
  dialogs.inspect(...args);
  return b.until(() => b.find("aside.drawer.open"));
}

test("JSON keeps its exact text, with keys, strings, numbers and literals colored", async () => {
  const state = {
    'a "quoted": key\\': 'true: 12 <b>&amp;</b> \\" null',
    unicode: "☕\n\u0007",
    numbers: [-1.5, 2e-7, 3e21, 0],
    literals: [true, false, null],
    empty: { list: [], text: "" },
  };
  const panel = await inspect(trace({ state, questions: undefined }));
  const pre = panel.querySelector("pre");
  const request = { model: "jev-1.14.0", state };
  assert.equal(pre.textContent, JSON.stringify(request, null, 2));
  const colored = (name) => pre.querySelectorAll(`.${name}`).map((node) => node.textContent);
  assert.deepEqual(
    colored("j-key").map((text) => JSON.parse(text.slice(0, -1))),
    ["model", "state", 'a "quoted": key\\', "unicode", "numbers", "literals", "empty", "list", "text"],
  );
  assert.deepEqual(
    colored("j-str").map((text) => JSON.parse(text)),
    ["jev-1.14.0", 'true: 12 <b>&amp;</b> \\" null', "☕\n\u0007", ""],
  );
  assert.deepEqual(colored("j-num"), ["-1.5", "2e-7", "3e+21", "0"]);
  assert.deepEqual(colored("j-lit"), ["true", "false", "null"]);
  assert.equal(b.button("Open in Workbench").classList.contains("hidden"), true, "a request without questions");
  b.key("Escape");
});

test("the drawer names the call, switches to its response and opens each call on the request", async () => {
  const panel = await inspect(trace(), "Shield · one Jev request");
  assert.equal(panel.querySelector("h3").textContent, "Shield · one Jev request");
  assert.deepEqual(
    panel.querySelectorAll(".stat").map((node) => node.textContent),
    ["modeljev-1.14.0", "questions1", "latency412 ms", "input tokens96", "cost$0.0000384"],
  );
  b.button("Response").click();
  assert.match(panel.querySelector("pre").textContent, /"noul": 0\.93/);
  assert.equal(b.button("Response").getAttribute("aria-pressed"), "true");
  assert.equal(b.button("Request").getAttribute("aria-pressed"), "false");
  const copy = panel.querySelectorAll("button").find((button) => button.getAttribute("title") === "Copy JSON");
  copy.click();
  await b.until(() => b.copied.length);
  assert.deepEqual(JSON.parse(b.copied[0]), trace().response);
  b.key("Escape");
  await inspect(trace());
  assert.equal(b.button("Request").getAttribute("aria-pressed"), "true");
  b.key("Escape");
});

test("Open in Workbench hands over the request under the page's name, without answers", async () => {
  await inspect(trace(), "Shield · one Jev request");
  b.storage.key = (index) => [...b.storage.map.keys()][index];
  b.button("Open in Workbench").click();
  const { url, target } = await b.until(() => b.opened[0]);
  assert.equal(target, "_blank");
  const id = url.replace("/workbench#handoff/", "");
  const handed = JSON.parse(b.storage.map.get(`jev:workbench-handoff:${id}`));
  assert.equal(handed.source, "Shield");
  assert.deepEqual(handed.questions, QUESTIONS);
  assert.equal(JSON.stringify(handed).includes("0.93"), false);
  b.key("Escape");
});
