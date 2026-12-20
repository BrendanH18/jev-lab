// Saving a file from the page (static/js/download.js).
// Run with: node --test tests/js/download.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { installBrowser } from "./chrome-dom.mjs";

const b = installBrowser();
const { downloadBlob, downloadText } = await import("../../static/js/download.js");

test("download helpers append, click, remove and revoke object URLs after one second", async () => {
  const createBefore = URL.createObjectURL,
    revokeBefore = URL.revokeObjectURL,
    appendBefore = b.body.append,
    blobs = [],
    clicks = [],
    revoked = [],
    timersBefore = b.timers.length;
  URL.createObjectURL = (blob) => {
    blobs.push(blob);
    return `blob:download-${blobs.length}`;
  };
  URL.revokeObjectURL = (url) => revoked.push(url);
  b.body.append = function (...nodes) {
    for (const node of nodes) {
      node.addEventListener("click", () => clicks.push({ node, parent: node.parentNode }));
    }
    return appendBefore.apply(this, nodes);
  };
  try {
    const archive = new Blob(["zip"], { type: "application/zip" });
    downloadBlob("archive.zip", archive);
    downloadText("notes.txt", "sample content", "text/plain");
    assert.deepEqual(
      clicks.map(({ node }) => [node.getAttribute("download"), node.className]),
      [
        ["archive.zip", "hidden"],
        ["notes.txt", "hidden"],
      ],
    );
    assert.ok(
      clicks.every(({ parent }) => parent === b.body),
      "links are appended before they are clicked",
    );
    assert.ok(
      clicks.every(({ node }) => node.parentNode === null),
      "links are removed after clicking",
    );
    assert.deepEqual(
      blobs.map(({ type }) => type),
      ["application/zip", "text/plain;charset=utf-8"],
    );
    assert.equal(blobs[0], archive, "downloadBlob hands over the caller's Blob unchanged");
    assert.equal(await blobs[1].text(), "sample content");
    const timers = b.timers.slice(timersBefore);
    assert.deepEqual(
      timers.map(({ ms }) => ms),
      [1000, 1000],
    );
    assert.deepEqual(revoked, []);
    timers.forEach(({ fn }) => fn());
    assert.deepEqual(revoked, ["blob:download-1", "blob:download-2"]);
  } finally {
    URL.createObjectURL = createBefore;
    URL.revokeObjectURL = revokeBefore;
    b.body.append = appendBefore;
  }
});
