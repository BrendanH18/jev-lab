import assert from "node:assert/strict";
import { test } from "node:test";

import { AUDIT_CALCULATORS } from "../../static/js/audit-calculators.js";
import { runCalculator } from "../../static/js/calculator-inputs.js";
import { INTERVAL_CALCULATORS } from "../../static/js/interval-calculators.js";

function checkCalculators(calculators, cases) {
  for (const calculator of calculators) {
    const reference = cases[calculator.id];
    test(calculator.title, () => {
      for (const { values, expect, tolerance = 1e-9 } of [reference, ...(reference.more || [])]) {
        const result = runCalculator(calculator, values);
        if (typeof expect === "function") {
          expect(result);
        } else if (Array.isArray(expect)) {
          assert.deepEqual(
            result.rows.map(([label]) => label),
            expect.map(([label]) => label),
          );
          expect.forEach(([label, expected], index) => {
            const actual = result.rows[index][1];
            if (typeof expected === "number" && typeof actual === "number") {
              assert.ok(
                Math.abs(actual - expected) <= tolerance * Math.max(1, Math.abs(expected)),
                `${label}: expected ${expected}, got ${actual}`,
              );
            } else {
              assert.equal(actual, expected, label);
            }
          });
        } else {
          assert.deepEqual(result.table, expect.table);
        }
      }
      for (const values of reference.invalid || []) {
        assert.throws(() => runCalculator(calculator, values));
      }
    });
  }
}
const STRATA = "retail, 8000, 0.05\nwholesale, 2000, 0.2";

checkCalculators(AUDIT_CALCULATORS, {
  // 40 errors in 2,000 rows: hypergeometric P(X <= c) first at or below 0.05 at n = 143 (c = 0) and 225 (c = 1);
  // binomial at 149 and 236.
  finite_batch_audit: {
    values: { size: "2000", rate: "0.02", allowed: "0", level: "0.95" },
    expect: [
      ["Errors in the batch at that rate", 40],
      ["Rows to audit (finite batch)", 143],
      ["Rows to audit ignoring the batch size", 149],
      ["Share of the batch audited", 0.0715],
    ],
    more: [
      {
        values: { size: "2000", rate: "0.02", allowed: "1", level: "0.95" },
        expect: (result) => {
          assert.equal(result.rows[1][1], 225);
          assert.equal(result.rows[2][1], 236);
        },
      },
      {
        // One error is the smallest positive count. The chance of missing it in n draws is (100 − n)/100.
        values: { size: "100", rate: "0.000000000001", allowed: "0", level: "0.95" },
        expect: (result) => {
          assert.equal(result.rows[0][1], 1);
          assert.equal(result.rows[1][1], 95);
        },
      },
      {
        // At least two errors. The chance of missing both is 23*22/(100*99) at 77 draws and 22*21/(100*99) at 78.
        values: { size: "100", rate: "0.010000000001", allowed: "0", level: "0.95" },
        expect: (result) => {
          assert.equal(result.rows[0][1], 2);
          assert.equal(result.rows[1][1], 78);
        },
      },
      {
        // 0.14 * 100 rounds slightly above 14 in binary floating point.
        values: { size: "100", rate: "0.14", allowed: "0", level: "0.95" },
        expect: (result) => assert.equal(result.rows[0][1], 14),
      },
      {
        // Missing the single error in nine draws has probability exactly 10%.
        values: { size: "10", rate: "0.1", allowed: "0", level: "0.9" },
        expect: (result) => assert.equal(result.rows[1][1], 9),
      },
    ],
    invalid: [
      { size: "100", rate: "0.01", allowed: "1", level: "0.95" },
      { size: "100", rate: "1", allowed: "0", level: "0.95" },
    ],
  },
  // Proportional 400 · 0.8 and 400 · 0.2. Neyman 400 · 8000 √0.0475 / (8000 √0.0475 + 2000 · 0.4) = 274.19 -> 274 and 126.
  stratified_allocation: {
    values: { strata: STRATA, total: "400" },
    expect: {
      table: {
        columns: ["Stratum", "Rows", "Expected rate", "Proportional", "Neyman"],
        rows: [
          ["retail", 8000, 0.05, 320, 274],
          ["wholesale", 2000, 0.2, 80, 126],
        ],
      },
    },
    more: [
      // a and b would get 115.5 and 11.5 rows by Neyman, more than they hold: capped at 100 and 10, c takes the other 90.
      // Proportional quotas 2000/111, 200/111, 20000/111 floor to 199 rows; the extra one goes to b (largest remainder).
      {
        values: { strata: "a, 100, 0.5\nb, 10, 0.5\nc, 1000, 0.001", total: "200" },
        expect: {
          table: {
            columns: ["Stratum", "Rows", "Expected rate", "Proportional", "Neyman"],
            rows: [
              ["a", 100, 0.5, 18, 100],
              ["b", 10, 0.5, 2, 10],
              ["c", 1000, 0.001, 180, 90],
            ],
          },
        },
      },
      // Three equal strata: 33⅓ each, the spare row goes to the first line.
      {
        values: { strata: "1000, 0.1\n1000, 0.1\n1000, 0.1", total: "100" },
        expect: (result) =>
          assert.deepEqual(
            result.table.rows.map((row) => [row[0], row[3], row[4]]),
            [
              ["Stratum 1", 34, 34],
              ["Stratum 2", 33, 33],
              ["Stratum 3", 33, 33],
            ],
          ),
      },
    ],
    invalid: [
      { strata: STRATA, total: "10001" },
      { strata: "retail, 8000, 0.05", total: "10" },
      { strata: "a, 0, 0.1\nb, 10, 0.1", total: "5" },
      { strata: "a, 10, 2\nb, 10, 0.1", total: "5" },
    ],
  },
  // Cochran with V = (0.02 / 1.96)²: (Σ W S)² / (V + Σ W S² / N), Σ W S² / (V + Σ W S² / N) and p(1 − p) / (V + p(1 − p) / N).
  stratified_total: {
    values: { strata: STRATA, margin: "0.02", level: "0.95" },
    expect: [
      ["Rows with Neyman allocation", 583],
      ["Rows with proportional allocation (approximate)", 630],
      ["Rows as one simple random sample", 661],
      ["Expected overall error rate", 0.08],
    ],
    invalid: [{ strata: STRATA, margin: "0", level: "0.95" }],
  },
});

test("the stratified allocations always add up to the total", () => {
  const tool = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_allocation");
  for (const total of [1, 7, 99, 401, 1110]) {
    const rows = tool.compute({ strata: "a, 100, 0.5\nb, 10, 0.5\nc, 1000, 0.001", total }).table.rows;
    assert.equal(
      rows.reduce((sum, row) => sum + row[3], 0),
      total,
    );
    assert.equal(
      rows.reduce((sum, row) => sum + row[4], 0),
      total,
    );
    rows.forEach((row) => assert.ok(row[4] <= row[1] && row[3] <= row[1]));
  }
});

test("the minimum Neyman total meets the margin when a stratum fills", () => {
  const strata = "high,250,0.5\nlow,1000,0.01";
  const planner = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_total");
  const allocator = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_allocation");
  const [[, total]] = planner.compute({ strata, margin: 0.002, level: 0.95 });
  const allocation = (total) => allocator.compute({ strata, total }).table.rows.map((row) => row[4]);
  const margin = ([high, low]) =>
    1.959963984540054 * Math.sqrt(0.2 ** 2 * 0.25 * (1 / high - 1 / 250) + 0.8 ** 2 * 0.0099 * (1 / low - 1 / 1000));

  assert.equal(total, 1109);
  assert.deepEqual(allocation(total), [250, 859]);
  assert.ok(margin(allocation(total)) <= 0.002);
  assert.ok(margin(allocation(total - 1)) > 0.002);
});

test("Neyman allocation samples a small stratum with nonzero spread", () => {
  const strata = "large,1000,0.5\nsmall,1,0.01";
  const planner = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_total");
  const allocator = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_allocation");
  const [[, total]] = planner.compute({ strata, margin: 0.5, level: 0.95 });
  // The one-row stratum is fully sampled. In the large stratum, 4 rows give a margin of 0.489 and 3 give 0.564.
  assert.equal(total, 5);
  assert.deepEqual(
    allocator.compute({ strata, total }).table.rows.map((row) => row[4]),
    [4, 1],
  );
});

test("large quotas round without exceeding stratum capacity", () => {
  const allocator = AUDIT_CALCULATORS.find((feature) => feature.id === "stratified_allocation");
  const rows = allocator.compute({
    strata: "small,2251799813685246,0\nlarge,6755399441055744,0",
    total: 9007199254740990,
  }).table.rows;
  for (const [, size, , proportional, neyman] of rows) {
    assert.equal(proportional, size);
    assert.equal(neyman, size);
  }
});

// Tests of the Toolbox confidence intervals and sample sizes. Expected values are published reference values (Wilson 5/10, Clopper-Pearson
// 5/10, Newcombe 1998's 56/70 − 48/80 example, and the 385/278 margin table), closed
// forms (0/n and n/n exact bounds, rule-of-three style bounds) or arithmetic worked out by hand.
checkCalculators(INTERVAL_CALCULATORS, {
  wilson_interval: {
    values: { k: "5", n: "10" },
    expect: [
      ["Proportion", 0.5],
      ["Lower bound", 0.236593090512564],
      ["Upper bound", 0.7634069094874361],
      ["Interval width", 0.7634069094874361 - 0.236593090512564],
    ],
    tolerance: 1e-12,
    more: [
      {
        values: { k: 0, n: 20, level: "0.9" },
        expect: [
          ["Proportion", 0],
          ["Lower bound", 0],
          ["Upper bound", 0.11915783736096448],
          ["Interval width", 0.11915783736096448],
        ],
        tolerance: 1e-12,
      },
    ],
    invalid: [
      { k: 11, n: 10 },
      { k: 1, n: 0 },
      { k: "", n: 10 },
      { k: 1.5, n: 10 },
    ],
  },
  clopper_pearson: {
    values: { k: 5, n: 10 },
    expect: [
      ["Proportion", 0.5],
      ["Lower bound", 0.18708602844739858],
      ["Upper bound", 0.8129139715526015],
    ],
    tolerance: 1e-9,
    more: [
      {
        values: { k: 0, n: 10 },
        expect: [
          ["Proportion", 0],
          ["Lower bound", 0],
          ["Upper bound", 1 - 0.025 ** (1 / 10)],
        ],
        tolerance: 1e-9,
      },
      {
        values: { k: 10, n: 10 },
        expect: [
          ["Proportion", 1],
          ["Lower bound", 0.025 ** (1 / 10)],
          ["Upper bound", 1],
        ],
        tolerance: 1e-9,
      },
      {
        values: { k: 3, n: 20, level: "0.99" },
        expect: [
          ["Proportion", 0.15],
          ["Lower bound", 0.017642637954194573],
          ["Upper bound", 0.449465406739486],
        ],
        tolerance: 1e-8,
      },
      // k = 1 of n = 100,000 at 99%: the lower bound has the closed form 1 − (1 − 0.005)^(1/n) = 5.0125e-8; the upper bound
      // is the chi-square (4 df, 0.995) quantile 14.860259 ÷ 2n = 7.42990e-5 (large-n Poisson limit, so a looser check).
      {
        values: { k: 1, n: 100000, level: "0.99" },
        expect: (result) => {
          assert.ok(Math.abs(result.rows[1][1] - (1 - 0.995 ** 1e-5)) < 1e-15);
          assert.ok(Math.abs(result.rows[2][1] - 14.860259 / 2e5) < 1e-8);
        },
      },
    ],
    invalid: [
      { k: 4, n: 3 },
      { k: 1, n: 100001 },
    ],
  },
  zero_errors_bound: {
    values: { n: 100 },
    expect: [
      ["Error rate is at most", 0.029513049607039932],
      ["Accuracy is at least", 0.9704869503929601],
      ["Shortcut: −ln(1 − confidence) ÷ n", 0.029957322735539908],
    ],
    tolerance: 1e-12,
    // 99%, 50 rows: 1 − 0.01^(1/50) and ln(100) ÷ 50 (Python's math module).
    more: [
      {
        values: { n: 50, level: "0.99" },
        expect: [
          ["Error rate is at most", 0.08798916064409024],
          ["Accuracy is at least", 1 - 0.08798916064409024],
          ["Shortcut: −ln(1 − confidence) ÷ n", 0.09210340371976182],
        ],
        tolerance: 1e-12,
      },
      {
        // With t = ln(20) / 10^12, the bound is t − t²/2 to within 5e-36.
        values: { n: 1e12 },
        expect: ({ rows }) => {
          assert.ok(Math.abs(rows[0][1] - 2.9957322735495038e-12) < 1e-26);
          assert.equal(rows[1][1], "1 − 2.996e-12");
        },
      },
    ],
    invalid: [{ n: 0 }],
  },
  newcombe_difference: {
    values: { k1: 56, n1: 70, k2: 48, n2: 80 },
    expect: [
      ["First proportion", 0.8],
      ["Second proportion", 0.6],
      ["Difference (first − second)", 0.2],
      ["Lower bound", 0.0524],
      ["Upper bound", 0.3339],
    ],
    tolerance: 6e-5,
    invalid: [{ k1: 71, n1: 70, k2: 1, n2: 2 }],
  },
  rows_for_margin: {
    values: { margin: 0.05, population: 1000 },
    expect: [
      ["Rows needed", 385],
      ["With the population correction", 278],
    ],
    more: [
      {
        values: { margin: 0.03, p: 0.2, level: "0.9" },
        expect: [
          ["Rows needed", 481],
          ["With the population correction", null],
        ],
      },
      // 2.5758293^2 × 0.25 ÷ 0.01 = 165.87 → 166; with 200 people: 165.87 ÷ (1 + 164.87 ÷ 200) = 90.92 → 91.
      {
        values: { margin: 0.1, level: "0.99", population: 200 },
        expect: [
          ["Rows needed", 166],
          ["With the population correction", 91],
        ],
      },
    ],
    invalid: [{ margin: 0 }, { margin: 0.05, p: 1.5 }],
  },
  margin_for_rows: {
    values: { n: 400, population: 2000 },
    expect: [
      ["Margin of error", 0.04899909961350135],
      ["With the population correction", 0.0438370876709984],
    ],
    tolerance: 1e-12,
    more: [
      {
        values: { n: 400 },
        expect: [
          ["Margin of error", 0.04899909961350135],
          ["With the population correction", null],
        ],
        tolerance: 1e-12,
      },
      // 1.6448536 × √(0.9 × 0.1 ÷ 100) = 0.0493456.
      {
        values: { n: 100, p: 0.9, level: "0.9" },
        expect: [
          ["Margin of error", 0.04934560880854415],
          ["With the population correction", null],
        ],
        tolerance: 1e-12,
      },
    ],
    invalid: [{ n: 400, population: 100 }],
  },
  rows_with_no_errors: {
    values: { rate: 0.01 },
    expect: [
      ["Rows that must all be right", 299],
      ["Shortcut: −ln(1 − confidence) ÷ rate", 300],
    ],
    more: [
      {
        values: { rate: 0.02, level: "0.99" },
        expect: [
          ["Rows that must all be right", 228],
          ["Shortcut: −ln(1 − confidence) ÷ rate", 231],
        ],
      },
      {
        // −ln(1 − p) = p + p²/2 + O(p³); at p = 10⁻¹² the exact quota is about 2995732273552.492.
        values: { rate: "1e-12" },
        expect: [
          ["Rows that must all be right", 2_995_732_273_553],
          ["Shortcut: −ln(1 − confidence) ÷ rate", 2_995_732_273_554],
        ],
        tolerance: 0,
      },
    ],
    invalid: [{ rate: 0 }, { rate: 1 }, { rate: "1e-20" }],
  },
});
