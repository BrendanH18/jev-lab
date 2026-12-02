import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { installBrowser, makeEvent } from "./chrome-dom.mjs";

const reply = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
const decision = (action) => ({
  action,
  text: "A fixed reply.",
  reason: "Policy decision.",
  evidence: { asks_for_person: 0.6, frustration: 0, missed: 0, resolved: 0, intent_prob: 1 },
});

test("Counter waits for the latest policy replay and lets a failed replay be retried", async (t) => {
  const browser = installBrowser({ path: "/counter" });
  const doc = browser.document;
  doc.createElementNS = (_, tag) => doc.createElement(tag);
  const main = doc.createElement("main");
  for (const id of ["samples", "chat", "compose", "result", "policy"]) {
    const section = doc.createElement("div");
    section.id = id;
    main.append(section);
  }
  browser.body.append(main);
  const setup = {
    examples: [{ label: "Shipping", turns: ["Where is it?", "Thanks!"] }],
    policy: {
      person_at: 0.5,
      frustration_at: 2.5,
      streak_turns: 2,
      missed_at: 0.5,
      missed_turns: 2,
      intent_min: 0.6,
      resolved_at: 0.7,
    },
  };
  const turns = [];
  const replays = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    if (path === "/api/counter/setup") return reply(setup);
    if (path === "/api/counter/turn") {
      const body = JSON.parse(opts.body);
      turns.push(body);
      return reply({
        answers: {},
        meta: { latency_ms: 10 },
        decisions: body.transcript.filter(({ speaker }) => speaker === "customer").map(() => decision("reply")),
      });
    }
    if (path === "/api/counter/decide") {
      const { promise, resolve } = Promise.withResolvers();
      replays.push({ policy: JSON.parse(opts.body).policy, resolve });
      return promise;
    }
    return fetch(path, opts);
  });
  await import("../../static/js/counter.js");
  await setImmediate();
  const error = t.mock.method(console, "error", () => {});

  const input = () => browser.find("#compose textarea");
  const send = () => browser.find("#send-turn");
  const next = () => browser.find("#sample-turn");
  const setThreshold = (value) => {
    const slider = browser.find("#policy-person_at");
    slider.value = value;
    slider.dispatchEvent(makeEvent("input"));
  };
  setThreshold(1);
  input().focus();
  next().click();
  await setImmediate();
  const draft = "Could you check the tracking link?";
  input().value = draft;
  input().dispatchEvent(makeEvent("input"));
  assert.equal(send().disabled, false);
  assert.equal(next().disabled, false);

  const assertBlocked = () => {
    assert.equal(send().disabled, true);
    assert.equal(next().disabled, true);
    // Dispatch anyway to exercise the send handler as well as the disabled controls.
    send().click();
    next().click();
    assert.equal(turns.length, 1);
  };
  setThreshold(0.95);
  assertBlocked();
  assert.equal(replays.length, 0);
  browser.runTimers();
  assert.equal(replays.length, 1);
  assertBlocked();

  browser.button("Reset policy").click();
  browser.runTimers();
  assert.equal(replays[1].policy.person_at, 0.5);
  replays[0].resolve(reply({ decisions: [decision("reply")], compute_ms: 1 }));
  await setImmediate();
  assertBlocked();

  replays[1].resolve(reply({ error: "Replay unavailable" }, 503));
  await setImmediate();
  assert.deepEqual(
    error.mock.calls.map((call) => call.arguments[0].message),
    ["Replay unavailable"],
  );
  assert.equal(browser.find(".toast.error").textContent, "Replay unavailable");
  assert.match(browser.find("#compose-hint").textContent, /Replay failed/i);
  assertBlocked();
  const retry = browser.find("#retry-policy");
  assert.equal(retry.hidden, false);
  browser.button("Retry policy replay").click();
  assert.equal(retry.hidden, true);
  assert.deepEqual(replays[2].policy, replays[1].policy);
  assertBlocked();
  replays[2].resolve(reply({ decisions: [decision("handoff")], compute_ms: 1 }));
  await setImmediate();
  assert.match(browser.find("#compose-hint").textContent, /current policy hands this chat to a person/i);
  assertBlocked();

  setThreshold(1);
  browser.runTimers();
  replays[3].resolve(reply({ decisions: [decision("reply")], compute_ms: 1 }));
  await setImmediate();
  assert.equal(input().value, draft);
  assert.equal(send().disabled, false);
  assert.equal(next().disabled, false);
  send().click();
  await setImmediate();
  assert.equal(turns.length, 2);
  assert.equal(turns[1].transcript.at(-1).text, draft);
  assert.equal(turns[1].policy.person_at, 1);
});
