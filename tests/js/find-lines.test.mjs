import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { documentLines } from "../../static/js/find-lines.js";

const boundaries = ["\n", "\r\n", "\r", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029"];

test("Find uses the same nonblank lines and order as the server", () => {
  const documents = [
    "",
    "No terminator",
    ...boundaries.flatMap((boundary) => [
      boundary,
      `First${boundary}Second`,
      `${boundary} First ${boundary}${boundary}`,
    ]),
    boundaries.reduce((text, boundary, index) => `${text}${boundary}Line ${index + 1}`, "Line 0"),
    "\u2003\t\x1f",
    "\u2003\x1f One \x1f\u00a0\n\t\n\ufeff\n Two \ufeff ",
  ];
  const expected = JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        `
import json
import sys
from jev.find import split_lines
print(json.dumps([split_lines(doc) for doc in json.load(sys.stdin)]))
`,
      ],
      { cwd: new URL("../..", import.meta.url), input: JSON.stringify(documents), encoding: "utf8" },
    ),
  );
  for (const [index, document] of documents.entries()) {
    assert.deepEqual(documentLines(document), expected[index], JSON.stringify(document));
  }
});
