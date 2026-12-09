// api() in static/js/common.js: a 2xx response whose body is not JSON must throw instead of
// being handed to callers as success data, and error responses keep their status and reason.
// Run with: node --test tests/js/api-parse.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadChrome } from "./chrome-dom.mjs";

const { common } = await loadChrome();

const respond = (res) => {
  globalThis.fetch = async () => res;
};

test("api returns the parsed body for a valid JSON success", async () => {
  respond({ ok: true, status: 200, json: async () => ({ rows: [1, 2] }) });
  assert.deepEqual(await common.api("/api/rows"), { rows: [1, 2] });
});

test("api throws when a 2xx body is not JSON", async () => {
  respond({
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  });
  await assert.rejects(
    common.api("/api/rows"),
    (err) => err.message === "Invalid response from server" && err.status === 200,
  );
});

test("api throws with status and reason for an error response", async () => {
  respond({ ok: false, status: 400, json: async () => ({ error: "Bad input", reason: "field" }) });
  await assert.rejects(common.api("/api/rows"), (err) => err.status === 400 && err.reason === "field");
});

test("api throws for an error response whose body is not JSON", async () => {
  respond({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  });
  await assert.rejects(common.api("/api/rows"), (err) => err.status === 502);
});
