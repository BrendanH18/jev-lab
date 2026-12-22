// api() in static/js/api.js: a 2xx response whose body is not JSON must throw instead of
// being handed to callers as success data, and error responses keep their status and reason. handleError() shows
// every failure that api() has not already shown.
// Run with: node --test tests/js/api-parse.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadChrome } from "./chrome-dom.mjs";

const {
  browser: b,
  api: { api, currentStatus, handleError, refreshStatus, setStatus },
} = await loadChrome();

const respond = (res) => {
  globalThis.fetch = async () => res;
};

test("reads and writes send the page's session token only in the header", async (t) => {
  const origin = new URL(b.location.href).origin;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path, opts) => {
    requests.push(new Request(new URL(path, origin), opts));
    return Response.json(b.status);
  });
  setStatus({ configured: false });
  const body = { text: "Harbor Coffee" };
  await api("/api/models");
  await api("/api/workbench/run", body);
  b.runTimers(); // the write schedules a status refresh
  await b.until(() => currentStatus().model === b.status.model);
  const token = b.find('meta[name="jev-csrf"]').content;
  assert.ok(token);
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    [`GET ${origin}/api/models`, `POST ${origin}/api/workbench/run`, `GET ${origin}/api/status`],
  );
  for (const request of requests) assert.equal(request.headers.get("X-Jev-Token"), token);
  assert.equal(requests[1].headers.get("Content-Type"), "application/json");
  assert.deepEqual(await requests[1].json(), body);
});

test("a late status response cannot restore a superseded model or notify other panels of it", async (t) => {
  const response = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => response.promise);
  const published = [];
  const record = (event) => published.push(event.detail);
  b.window.addEventListener("jev:status", record);
  t.after(() => b.window.removeEventListener("jev:status", record));

  setStatus(b.status);
  const pending = refreshStatus();
  const newer = { ...b.status, model: "jev-1.14.2" };
  setStatus(newer);
  response.resolve(Response.json({ ...b.status, model: "jev-1.14.1" }));
  assert.deepEqual(await pending, newer);
  assert.deepEqual(currentStatus(), newer);
  assert.match(b.find("#key-pill").textContent, /jev-1\.14\.2/);
  assert.deepEqual(published, []);
});

test("api returns the parsed body for a valid JSON success", async () => {
  respond({ ok: true, status: 200, json: async () => ({ rows: [1, 2] }) });
  assert.deepEqual(await api("/api/rows"), { rows: [1, 2] });
});

test("api throws when a 2xx body is not JSON", async () => {
  respond({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  });
  await assert.rejects(api("/api/rows"), (err) => err.message === "Invalid response from server" && err.status === 200);
});

test("api throws with status and reason for an error response", async () => {
  respond({ ok: false, status: 400, json: async () => ({ error: "Bad input", reason: "field" }) });
  await assert.rejects(api("/api/rows"), (err) => err.status === 400 && err.reason === "field");
});

test("api throws for an error response whose body is not JSON", async () => {
  respond({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  });
  await assert.rejects(api("/api/rows"), (err) => err.status === 502);
});

// The error toasts shown so far, cleared for the next test.
function shownErrors() {
  const host = b.document.querySelector(".toast-host");
  const texts = (host?.children || [])
    .filter((el) => el.getAttribute("data-kind") === "error")
    .map((el) => el.textContent);
  host?.replaceChildren();
  return texts;
}

const failWith = async (status, body) => {
  respond({ ok: false, status, json: async () => body });
  await api("/api/claims/check", {}).then(() => assert.fail("expected a failure"), handleError);
};

test("a key TypeSafe rejects while one is connected is reported, not dropped", async () => {
  console.error = () => {};
  setStatus({ ...b.status, configured: true });
  const rejected = "TypeSafe rejected the API key (401): invalid key";
  await failWith(401, { error: rejected, jev_status: 401 });
  assert.deepEqual(shownErrors(), [rejected]);
  const forbidden = "TypeSafe rejected the API key (403): this key cannot use jev-1.14.0";
  await failWith(403, { error: forbidden, jev_status: 403 });
  assert.deepEqual(shownErrors(), [forbidden]);
});

test("a stale session token asks for a reload once", async () => {
  console.error = () => {};
  await failWith(403, { error: "Refused: missing or stale session token. Reload the page.", reason: "token" });
  assert.deepEqual(shownErrors(), ["Session changed. Reload the page."]);
});

test("a missing key opens the settings instead of a toast", async () => {
  console.error = () => {};
  setStatus({ ...b.status, configured: false });
  await failWith(401, { error: "No TypeSafe API key yet.", jev_status: 401 });
  b.runTimers();
  const error = await b.until(() => b.find(".form-error"));
  assert.equal(error.textContent, "Connect a key to make live calls.");
  assert.deepEqual(shownErrors(), []);
});

test("a server that can't be reached is named, not the browser's network error", async () => {
  console.error = () => {};
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  await api("/api/claims/check", {}).then(() => assert.fail("expected a failure"), handleError);
  assert.deepEqual(shownErrors(), ["Could not reach Jev Lab. Check that it is running and try again."]);
});
