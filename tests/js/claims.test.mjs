import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installBrowser, makeEvent } from "./chrome-dom.mjs";

test("Claims shows the returned facts for the checked order and ignores a late policy decision", async (t) => {
  const browser = installBrowser({ path: "/claims" });
  const doc = browser.document;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  const main = doc.createElement("main");
  for (const id of ["claim-form", "result", "policy", "model-note"]) {
    const panel = doc.createElement("div");
    panel.id = id;
    main.append(panel);
  }
  browser.body.append(main);

  const order = {
    id: "A-1041",
    items: "Coffee bags",
    customer: "Maya Chen",
    total: 38,
    status: "delivered",
    days_since_delivery: 3,
    refunded: false,
  };
  const setup = {
    orders: [order, { ...order, id: "A-1042", customer: "Luis Ortega" }],
    examples: [{ label: "Torn bag", order: order.id, note: "The seal tore.", sample: "torn-bag" }],
    samples: [{ name: "torn-bag", url: "/img/samples/torn-bag.png", about: "Torn bag" }],
    policy: {
      damage_yes: 0.7,
      damage_no: 0.3,
      shows_order: 0.5,
      matches_note: 0.5,
      box_confidence: 0.6,
      full_refund_at: 1.5,
      auto_limit_usd: 100,
    },
  };
  const { id, ...facts } = order;
  const result = {
    facts: { ...facts, order: id, refunded: true },
    answers: { damage_kind: { type: "choice", choice: "torn_or_open" } },
    verdict: { decision: "reject", reasons: ["Already refunded"], checks: [] },
    evidence: { severity: 2, shows_item: 0.9, damage: 0.9, matches_note: 0.9 },
    location: { shown: false },
    trace: { request: { questions: {} } },
    meta: { question_count: 6, latency_ms: 10 },
  };
  const replay = Promise.withResolvers();
  const reply = (data) => ({ ok: true, json: async () => structuredClone(data) });
  const fetch = globalThis.fetch;
  let replays = 0;
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    if (path === "/api/claims/setup") return reply(setup);
    if (path === "/api/claims/check") return reply(result);
    if (path === "/api/claims/decide") {
      assert.equal(JSON.parse(opts.body).facts.refunded, true);
      replays++;
      return replay.promise;
    }
    return fetch(path, opts);
  });
  await import("../../static/js/claims.js");
  await setImmediate();

  const refunded = () => browser.findAll(".order-facts dd").at(-1).textContent;
  assert.equal(refunded(), "No");
  const note = browser.find("#claim-form textarea");
  note.setCustomValidity = () => {};
  note.reportValidity = () => true;
  browser.find("#run").click();
  await setImmediate();
  assert.match(browser.find("#result").textContent, /Already refunded/);
  assert.equal(refunded(), "Yes");
  assert.equal(browser.find("#claim-form option[selected]").value, id);
  assert.equal(browser.find("#claim-form textarea").textContent, "The seal tore.");

  browser.button("Reset to defaults").click();
  browser.runTimers();
  assert.equal(replays, 1);
  const select = browser.find("#claim-form select");
  select.value = "A-1042";
  select.dispatchEvent(makeEvent("change"));
  replay.resolve(reply(result));
  await setImmediate();
  assert.equal(refunded(), "No");
  assert.equal(browser.find("#claim-form option[selected]").value, "A-1042");
  assert.match(browser.find("#result").textContent, /Check the claim to see the decision here/);

  const otherSelect = browser.find("#claim-form select");
  otherSelect.value = id;
  otherSelect.dispatchEvent(makeEvent("change"));
  assert.equal(refunded(), "Yes");
});
