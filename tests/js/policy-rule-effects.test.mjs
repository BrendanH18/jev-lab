import assert from "node:assert/strict";
import { test } from "node:test";

import { policyRuleEffects, policyRuleEffectsCsv } from "../../static/js/policy-rule-report.js";

const RULE = "if department = wholesale then urgent = yes";
const row = (index, automated, correct, held, wrong, rules) => ({
  index,
  automated,
  correct,
  held,
  wrong,
  rules,
  answers: { urgent: { answer: "no", label: "yes" } },
});
const fixture = () => ({
  rows: [
    row(0, true, true, [], [], []),
    row(1, false, false, ["department"], ["department"], [1]),
    row(2, true, true, [], [], []),
    row(3, true, false, [], ["urgent"], []),
    row(4, false, true, [], [], [1]),
    row(5, false, false, ["department", "urgent"], ["department"], []),
    row(6, true, true, [], [], []),
    // The tuning run excludes this held-out row; its rule and outcome never affect the report.
    row(7, false, false, [], ["urgent"], [1]),
  ],
});
const tuning = new Set([0, 1, 2, 3, 4, 5, 6]);
const cost = { review: 2, error: 20, mistakes: [] };

test("Policy measures coverage, accuracy and rule costs over scored tuning rows", () => {
  const report = fixture();
  const base = policyRuleEffects(report, tuning, RULE, cost);
  assert.equal(base.rows, 7);
  assert.equal(base.heldByRulesOnly, 1);
  assert.deepEqual(base.caught, []);
  assert.equal(base.gatesClear / base.rows, 5 / 7);
  assert.equal(base.gatesCorrect / base.gatesClear, 4 / 5);
  assert.equal(base.costDelta, 2);
  assert.ok(Math.abs(base.costPer1000 - 2000 / 7) < 1e-12);
  assert.equal(
    policyRuleEffectsCsv(base.lines),
    '"rule line","rule","shown rows it holds","with a wrong gated answer","held by this rule alone","alone, with a wrong gated answer"\r\n' +
      `"1","${RULE}","2","1","1","0"\r\n`,
  );

  // This rule now catches a $20 mistake instead of merely adding a $2 review.
  report.rows[4] = row(4, false, false, [], ["urgent"], [1]);
  const caught = policyRuleEffects(report, tuning, RULE, cost);
  assert.deepEqual(
    caught.caught.map(({ index }) => index),
    [4],
  );
  assert.equal(caught.costDelta, -18);
  assert.ok(Math.abs(caught.costPer1000 + 18000 / 7) < 1e-12);

  const priced = policyRuleEffects(report, tuning, RULE, {
    ...cost,
    mistakes: [{ question: "urgent", label: "yes", answer: "no", cost: 30 }],
  });
  assert.equal(priced.costDelta, -28);
  assert.ok(Math.abs(priced.costPer1000 + 28000 / 7) < 1e-12);
});

test("Policy preserves source rule lines and reports no values without scored rows", () => {
  const report = fixture();
  const effects = policyRuleEffects(report, tuning, `# hold wholesale\n\n${RULE}`, cost);
  assert.deepEqual(effects.lines, [{ line: 3, text: RULE, holds: 0, wrong: 0, alone: 0, aloneWrong: 0 }]);
  assert.match(policyRuleEffectsCsv(effects.lines), /\r\n"3","if department = wholesale then urgent = yes","0",/);
  assert.equal(policyRuleEffects(null, tuning, RULE, cost).costPer1000, null);
  assert.equal(policyRuleEffects(report, tuning, RULE, null).costPer1000, null);
  assert.deepEqual(policyRuleEffects(report, tuning, "", cost).lines, []);
  assert.throws(() => policyRuleEffectsCsv([]), /No rule is in force/);
});
