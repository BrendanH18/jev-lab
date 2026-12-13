import assert from "node:assert/strict";
import { test } from "node:test";

import { AUDIT_CALCULATORS } from "../../static/js/audit-calculators.js";
import { formatValue, runCalculator } from "../../static/js/calculator-inputs.js";
import { INTERVAL_CALCULATORS } from "../../static/js/interval-calculators.js";
import { binomialCdf } from "../../static/js/stats.js";

// Two-sided normal quantiles for the offered levels (NIST/SEMATECH e-Handbook: 1.644854, 1.959964, 2.575829).
const Z = { 0.9: 1.6448536269514722, 0.95: 1.959963984540054, 0.99: 2.5758293035489004 };
const findTool = (list, id) => list.find((feature) => feature.id === id);

// The Clopper-Pearson bounds of k of n solve P(X >= k | lower) = tail and P(X <= k | upper) = tail.
function exactTails(rows, k, n, tail) {
  const [lower, upper] = [rows[1][1], rows[2][1]];
  if (k > 0) assert.ok(Math.abs(1 - binomialCdf(k - 1, n, lower) - tail) < 1e-12, `lower tail at ${lower}`);
  if (k < n) assert.ok(Math.abs(binomialCdf(k, n, upper) - tail) < 1e-12, `upper tail at ${upper}`);
}

// ---------- exact BigInt arithmetic for the audit references (no floating point) ----------

function chooseBig(n, k) {
  if (k < 0 || k > n) return 0n;
  let out = 1n;
  for (let i = 1; i <= k; i++) out = (out * BigInt(n - k + i)) / BigInt(i);
  return out;
}

// A decimal string as an exact fraction [numerator, denominator].
function decimal(text) {
  const [whole, fraction = ""] = text.split(".");
  return [BigInt(whole + fraction), 10n ** BigInt(fraction.length)];
}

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

// Tests of the Toolbox confidence intervals and sample sizes. Expected values are published reference values (Wilson
// 5/10, Clopper-Pearson 5/10, Newcombe 1998's Tables I and II, and the 385/278 margin table), closed forms (0/n and n/n
// bounds, rule-of-three style bounds), the equations that define a bound, or arithmetic worked out by hand.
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
      // Each exact bound is where its tail holds (1 − level) / 2: P(X ≥ k | lower) = P(X ≤ k | upper) = 0.005 at 99%
      // and 0.05 at 90%, checked with stats.js's binomialCdf (itself checked against exact BigInt sums).
      {
        values: { k: 3, n: 20, level: "0.99" },
        expect: ({ rows }) => {
          assert.equal(rows[0][1], 0.15);
          exactTails(rows, 3, 20, 0.005);
        },
      },
      { values: { k: 7, n: 30, level: "0.9" }, expect: ({ rows }) => exactTails(rows, 7, 30, 0.05) },
      // One trial: 0 of 1 has the upper bound 1 − 0.025 and 1 of 1 the lower bound 0.025.
      {
        values: { k: 0, n: 1 },
        expect: ({ rows }) => {
          assert.equal(rows[1][1], 0);
          assert.ok(Math.abs(rows[2][1] - 0.975) < 1e-12);
        },
      },
      {
        values: { k: 1, n: 1 },
        expect: ({ rows }) => {
          assert.ok(Math.abs(rows[1][1] - 0.025) < 1e-12);
          assert.equal(rows[2][1], 1);
        },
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
      // 90%, 10 rows: 1 − 0.1^(1/10) = 1 − 10^−0.1 and ln(10) ÷ 10.
      {
        values: { n: 10, level: "0.9" },
        expect: [
          ["Error rate is at most", 1 - 10 ** -0.1],
          ["Accuracy is at least", 10 ** -0.1],
          ["Shortcut: −ln(1 − confidence) ÷ n", Math.LN10 / 10],
        ],
        tolerance: 1e-12,
      },
    ],
    invalid: [{ n: 0 }],
  },
  // Newcombe RG, Interval estimation for the difference between independent proportions: comparison of eleven
  // methods, Statistics in Medicine 1998;17:873-890, Table II, method 10 (hybrid score), to four decimals:
  // examples (a) to (h).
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
    more: [
      ...[
        [9, 10, 3, 10, 0.1705, 0.809],
        [6, 7, 2, 7, 0.0582, 0.8062],
        [5, 56, 0, 29, -0.0381, 0.1926],
        [0, 10, 0, 20, -0.1611, 0.2775],
        [0, 10, 0, 10, -0.2775, 0.2775],
        [10, 10, 0, 20, 0.6791, 1],
        [10, 10, 0, 10, 0.6075, 1],
      ].map(([k1, n1, k2, n2, lower, upper]) => ({
        values: { k1, n1, k2, n2 },
        expect: [
          ["First proportion", k1 / n1],
          ["Second proportion", k2 / n2],
          ["Difference (first − second)", k1 / n1 - k2 / n2],
          ["Lower bound", lower],
          ["Upper bound", upper],
        ],
        tolerance: 6e-5,
      })),
      // 99% by hand: 0 of n has the Wilson upper bound z² / (n + z²), so 0/10 − 0/20 spans −z²/(20 + z²) to
      // z²/(10 + z²), and 10/10 − 0/10 starts at 1 − √2 z²/(10 + z²); z = 2.5758293035489004.
      {
        values: { k1: 0, n1: 10, k2: 0, n2: 20, level: "0.99" },
        expect: ({ rows }) => {
          const z2 = 2.5758293035489004 ** 2;
          assert.ok(Math.abs(rows[3][1] + z2 / (20 + z2)) < 1e-12);
          assert.ok(Math.abs(rows[4][1] - z2 / (10 + z2)) < 1e-12);
        },
      },
      {
        values: { k1: 10, n1: 10, k2: 0, n2: 10, level: "0.99" },
        expect: ({ rows }) => {
          const z2 = 2.5758293035489004 ** 2;
          assert.ok(Math.abs(rows[3][1] - (1 - (Math.SQRT2 * z2) / (10 + z2))) < 1e-12);
          assert.ok(Math.abs(rows[4][1] - 1) < 1e-12);
        },
      },
    ],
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
      // 90%, 5%: 0.95^44 = 0.1047 > 0.1 ≥ 0.95^45 = 0.0994, so 45 rows; ln(10) ÷ 0.05 = 46.05 → 47.
      {
        values: { rate: 0.05, level: "0.9" },
        expect: [
          ["Rows that must all be right", 45],
          ["Shortcut: −ln(1 − confidence) ÷ rate", 47],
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

// Newcombe RG, Two-sided confidence intervals for the single proportion: comparison of seven methods, Statistics in
// Medicine 1998;17:857-872, Table I: 95% intervals to four decimals, method 3 (Wilson score interval) and method 5
// (Clopper-Pearson exact interval).
const NEWCOMBE_TABLE_I = [
  { k: 81, n: 263, wilson: [0.2553, 0.3662], exact: [0.2527, 0.3676] },
  { k: 15, n: 148, wilson: [0.0624, 0.1605], exact: [0.0578, 0.1617] },
  { k: 0, n: 20, wilson: [0, 0.1611], exact: [0, 0.1684] },
  { k: 1, n: 29, wilson: [0.0061, 0.1718], exact: [0.0009, 0.1776] },
];

test("the Wilson and exact intervals match Newcombe's published table", () => {
  for (const { k, n, wilson, exact } of NEWCOMBE_TABLE_I) {
    for (const [id, expected] of [
      ["wilson_interval", wilson],
      ["clopper_pearson", exact],
    ]) {
      const { rows } = runCalculator(findTool(INTERVAL_CALCULATORS, id), { k, n, level: "0.95" });
      expected.forEach((value, index) => {
        const actual = rows[index + 1][1];
        assert.ok(Math.abs(actual - value) <= 5e-5, `${id} ${k}/${n}: ${actual} is not ${value} to four decimals`);
      });
    }
  }
});

test("Wilson bounds solve the score equation at every offered level", () => {
  // Wilson (1927): the interval is every p with (k/n − p)² ≤ z² p (1 − p) / n, so each bound is a root of that
  // quadratic (a bound of 0 for k = 0 and of 1 for k = n are roots too). Solving at the ends gives 0 of n an upper
  // bound of z² / (n + z²) and n of n a lower bound of n / (n + z²).
  const wilson = findTool(INTERVAL_CALCULATORS, "wilson_interval");
  for (const level of ["0.9", "0.95", "0.99"]) {
    const z2 = Z[level] ** 2;
    for (const [k, n] of [
      [0, 1],
      [1, 1],
      [0, 20],
      [3, 20],
      [5, 10],
      [20, 20],
      [81, 263],
      [999, 1000],
    ]) {
      const { rows } = runCalculator(wilson, { k, n, level });
      const [lower, upper] = [rows[1][1], rows[2][1]];
      assert.ok(lower <= k / n && k / n <= upper, `${k}/${n} at ${level}`);
      for (const bound of [lower, upper]) {
        const gap = (k / n - bound) ** 2 - (z2 * bound * (1 - bound)) / n;
        assert.ok(Math.abs(gap) < 1e-12, `${k}/${n} at ${level}: ${bound} misses the score equation by ${gap}`);
      }
      if (k === 0) assert.ok(lower === 0 && Math.abs(upper - z2 / (n + z2)) < 1e-12, `0/${n} at ${level}`);
      if (k === n) assert.ok(upper === 1 && Math.abs(lower - n / (n + z2)) < 1e-12, `${n}/${n} at ${level}`);
    }
  }
});

test("a Wilson interval with no successes starts at exactly 0, and one with all successes ends at exactly 1", () => {
  // The closed form left rounding residue at the ends: 0 of 11 at 90% showed a lower bound of 1.388e-17 instead of 0.
  const wilson = findTool(INTERVAL_CALCULATORS, "wilson_interval");
  for (const level of ["0.9", "0.95", "0.99"]) {
    for (let n = 1; n <= 300; n++) {
      const none = runCalculator(wilson, { k: 0, n, level }).rows;
      const all = runCalculator(wilson, { k: n, n, level }).rows;
      assert.ok(none[1][1] === 0 && all[2][1] === 1, `0/${n} and ${n}/${n} at ${level}`);
      assert.equal(formatValue(none[1][1]), "0");
    }
  }
});

test("finite batch sizes match exact hypergeometric and binomial sums (BigInt)", () => {
  // The smallest audit for which finding at most `allowed` errors has chance at most 1 − level, with K = ⌈rate · N⌉
  // errors among N rows: Σ_{j ≤ allowed} C(K, j) C(N − K, n − j) / C(N, n) without replacement, and
  // Σ_{j ≤ allowed} C(n, j) rate^j (1 − rate)^(n − j) with replacement. Each n is tried in turn, in exact fractions.
  const tool = findTool(AUDIT_CALCULATORS, "finite_batch_audit");
  const ALPHA = { 0.9: [1n, 10n], 0.95: [1n, 20n], 0.99: [1n, 100n] };
  for (const [size, rate, allowed, level] of [
    [2000, "0.02", 0, "0.95"],
    [2000, "0.02", 1, "0.95"],
    [500, "0.05", 2, "0.9"],
    [300, "0.1", 0, "0.99"],
    [1000, "0.003", 1, "0.95"],
    [50, "0.2", 3, "0.99"],
  ]) {
    const [num, den] = decimal(rate);
    const errors = Number((num * BigInt(size) + den - 1n) / den);
    const [an, ad] = ALPHA[level];
    let finite = allowed + 1;
    for (; ; finite++) {
      let tail = 0n;
      for (let j = 0; j <= allowed; j++) tail += chooseBig(errors, j) * chooseBig(size - errors, finite - j);
      if (tail * ad <= an * chooseBig(size, finite)) break;
    }
    const miss = den - num;
    let binomial = allowed + 1;
    let missPower = miss ** BigInt(binomial - allowed); // (den − num)^(n − allowed)
    let denPower = den ** BigInt(binomial);
    for (; ; binomial++, missPower *= miss, denPower *= den) {
      let tail = 0n;
      for (let j = 0; j <= allowed; j++)
        tail += chooseBig(binomial, j) * num ** BigInt(j) * miss ** BigInt(allowed - j) * missPower;
      if (tail * ad <= an * denPower) break;
    }
    const { rows } = runCalculator(tool, { size: String(size), rate, allowed: String(allowed), level });
    const label = `${size} rows, rate ${rate}, ${allowed} allowed, ${level}`;
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row[1]),
      [errors, finite, binomial],
      label,
    );
  }
});

// Strata of 12, 7, 20 and 5 rows; the 7-row stratum fills as the total grows, as in #91. Up to the constant 1 / N², the
// variance of the stratified estimate is V(n) = Σ N_h² S_h² (1 / n_h − 1 / N_h) with S_h² = p_h (1 − p_h) (Cochran,
// Sampling Techniques, 3rd ed., 5.3). The zero-rate stratum adds nothing, and every other stratum needs a row.
const SMALL_STRATA = [
  ["a", 12, 0.5],
  ["b", 7, 0.1],
  ["c", 20, 0.3],
  ["d", 5, 0],
];
const SMALL_TEXT = SMALL_STRATA.map((row) => row.join(", ")).join("\n");
const smallVariance = (counts) =>
  SMALL_STRATA.reduce(
    (sum, [, size, rate], i) => (rate === 0 ? sum : sum + size * size * rate * (1 - rate) * (1 / counts[i] - 1 / size)),
    0,
  );

// The least V over every whole-row split of each total, by exhaustive search.
function leastVariance() {
  const best = new Map();
  for (let a = 1; a <= 12; a++)
    for (let b = 1; b <= 7; b++)
      for (let c = 1; c <= 20; c++)
        for (let d = 0; d <= 5; d++) {
          const total = a + b + c + d,
            variance = smallVariance([a, b, c, d]);
          if (!best.has(total) || variance < best.get(total)) best.set(total, variance);
        }
  return best;
}

test("Neyman allocations reach the least variance of any whole-row split (exhaustive search)", () => {
  const best = leastVariance();
  const allocator = findTool(AUDIT_CALCULATORS, "stratified_allocation");
  for (let total = 3; total <= 44; total++) {
    const counts = allocator.compute({ strata: SMALL_TEXT, total }).table.rows.map((row) => row[4]);
    assert.equal(
      counts.reduce((sum, n) => sum + n, 0),
      total,
    );
    counts.forEach((n, i) => assert.ok(n >= 0 && n <= SMALL_STRATA[i][1], `${total}: ${counts}`));
    const variance = smallVariance(counts);
    assert.ok(
      Math.abs(variance - best.get(total)) < 1e-9,
      `${total}: ${counts} gives ${variance}, not ${best.get(total)}`,
    );
  }
});

test("the Neyman total for a margin is the smallest total any split can meet it with (exhaustive search)", () => {
  // The margin z √(V / N²) is met when V / N² ≤ (margin / z)².
  const best = leastVariance();
  const planner = findTool(AUDIT_CALCULATORS, "stratified_total");
  const seen = new Set();
  for (const level of ["0.9", "0.95", "0.99"]) {
    for (const margin of [0.2, 0.1, 0.05]) {
      let expected = 3;
      while (best.get(expected) / 44 ** 2 > (margin / Z[level]) ** 2) expected++;
      const [[, total]] = planner.compute({ strata: SMALL_TEXT, margin, level });
      assert.equal(total, expected, `margin ${margin} at ${level}`);
      seen.add(total);
    }
  }
  assert.ok(seen.size >= 5, "the cases reach different totals");
});
