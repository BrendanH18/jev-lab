import assert from "node:assert/strict";
import { test } from "node:test";

import { csvText } from "../../static/js/csv-export.js";

test("CSV quotes cells and escapes spreadsheet formula prefixes", () => {
  for (const value of ["=1+1", "+1", "-1", "@x", " =x", "\tx", "\rx", "\nx", "-"]) {
    assert.equal(csvText([[value]]), `"'${value}"\r\n`, JSON.stringify(value));
  }
  assert.equal(
    csvText([
      ['a "b"', 1, true, null],
      ["b", "=2"],
    ]),
    '"a ""b""","1","true",""\r\n"b","\'=2"\r\n',
  );
});
