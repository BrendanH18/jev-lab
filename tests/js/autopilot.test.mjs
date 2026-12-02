import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installBrowser } from "./chrome-dom.mjs";

test("Autopilot reports observed token differences for each comparison", async (t) => {
  const browser = installBrowser({ path: "/autopilot" });
  const doc = browser.document;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  browser.body.closest = () => null;
  const main = doc.createElement("main");
  for (const id of ["run", "step", "reset", "scores", "rows", "ledgers", "bench"]) {
    const node = doc.createElement("div");
    node.id = id;
    main.append(node);
  }
  const run = doc.createElement("button");
  run.id = "bench-btn";
  main.querySelector("#bench").append(run);
  browser.body.append(main);

  const world = { activity: [], balance: 0 };
  const reply = (data) => ({ ok: true, json: async () => data });
  const fetch = globalThis.fetch;
  const separate = { requests: 2, wall_ms: 10, questions: 12, input_tokens: 100 };
  let benchmark;
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    if (path === "/api/scenarios") return reply({ inbox: [] });
    if (path === "/api/autopilot/state") return reply({ records: [], integrated: world, naive: world });
    if (path === "/api/autopilot/benchmark") return reply(benchmark);
    return fetch(path, opts);
  });
  await import("../../static/js/autopilot.js");
  await setImmediate();

  const cases = [
    [99, 100, "1 fewer input token than the sequential pair and the parallel pair"],
    [100, 100, "the same number of input tokens as the sequential pair and the parallel pair"],
    [125, 150, "25 more input tokens than the sequential pair and 25 fewer input tokens than the parallel pair"],
  ];
  const comparisons = [];
  for (const [merged, parallel] of cases) {
    benchmark = {
      sequential: separate,
      parallel: { ...separate, input_tokens: parallel },
      merged: { ...separate, requests: 1, input_tokens: merged },
    };
    run.click();
    await setImmediate();
    comparisons.push(browser.findAll("#bench p").at(-1).textContent);
  }
  assert.deepEqual(
    comparisons,
    cases.map(([, , expected]) => `The merged call used ${expected}. Latency varies from run to run.`),
  );
});
