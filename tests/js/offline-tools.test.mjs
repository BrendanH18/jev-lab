import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("offline Workbench tools avoid network, paid actions and browser storage", () => {
  const modules = [
    "palette",
    "policy-rule-report",
    "review-copy-report",
    "stats",
    "audit-calculators",
    "workbench-build-checkpoints",
    "calculator-inputs",
    "interval-calculators",
    "workbench-policy-rule-effects",
    "workbench-review-copies",
    "workbench-toolbox",
  ];
  const online =
    /\/api\/|\b(?:api|fetch|XMLHttpRequest|WebSocket|sendBeacon|localStorage|sessionStorage|runCheck|runBulk|runCompare|runBuild)\b/;
  for (const module of modules) {
    const file = readFileSync(new URL(`../../static/js/${module}.js`, import.meta.url), "utf8");
    const source = file.replace(/ from "\.\/[\w-]+\.js";/g, ";"); // the names it imports count, not the file names
    assert.doesNotMatch(source, online, module);
  }
});
