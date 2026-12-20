// Text colors in static/css/app.css meet WCAG 2.x AA contrast (4.5:1) on every panel background in both themes,
// badge text included on its tinted background, and pages use the *-text tokens for text rather than the
// chart and border hues, which are too light or too dark to read.
// Run with: node --test tests/js/contrast.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const css = readFileSync(new URL("../../static/css/app.css", import.meta.url), "utf8");

// ---------- WCAG relative luminance and contrast ratio ----------
function parseColor(value) {
  const hex = value.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) return { rgb: [0, 2, 4].map((at) => Number.parseInt(hex[1].slice(at, at + 2), 16)), alpha: 1 };
  const rgba = value.trim().match(/^rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\s*\)$/);
  if (rgba) return { rgb: rgba.slice(1, 4).map(Number), alpha: Number(rgba[4]) };
  throw new Error(`unsupported color ${value}`);
}
const over = (top, under) => top.rgb.map((c, i) => c * top.alpha + under[i] * (1 - top.alpha));
function luminance(rgb) {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// ---------- the theme blocks ----------
function block(opener) {
  const start = css.indexOf(opener);
  assert.ok(start >= 0, `app.css has ${opener}`);
  const body = css.slice(start + opener.length, css.indexOf("}", start));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]),
  );
}
const dark = block(":root {");
const lightMedia = block(':root:not([data-theme="dark"]) {');
const lightPicked = block(':root[data-theme="light"] {');
const THEMES = { dark, light: { ...dark, ...lightMedia } };

const TEXT = ["text", "muted", "faint", "accent-text", "good-text", "warning-text", "critical-text", "series-text"];
const BACKGROUNDS = ["bg", "panel", "panel-2", "panel-3"];
const BADGES = [
  ["good-text", "good-soft"],
  ["warning-text", "warning-soft"],
  ["critical-text", "critical-soft"],
  ["series-text", "series-soft"],
  ["accent-text", "accent-soft"],
];
const AA = 4.5;

test("the contrast formula matches published WCAG reference ratios", () => {
  const ratio = (a, b) => contrast(parseColor(a).rgb, parseColor(b).rgb);
  assert.equal(ratio("#000000", "#ffffff"), 21);
  assert.equal(ratio("#ffffff", "#ffffff"), 1);
  // #777 on white is the classic near miss (4.48:1); #767676 is the lightest grey that passes (4.54:1).
  assert.equal(ratio("#777777", "#ffffff").toFixed(2), "4.48");
  assert.equal(ratio("#767676", "#ffffff").toFixed(2), "4.54");
  assert.equal(ratio("#ffffff", "#767676").toFixed(2), "4.54");
});

test("the system light theme and the picked light theme set the same colors", () => {
  assert.deepEqual(lightPicked, lightMedia);
});

for (const [theme, vars] of Object.entries(THEMES)) {
  test(`${theme} theme: every text color reaches ${AA}:1 on every panel background`, () => {
    const misses = [];
    for (const fg of TEXT)
      for (const bg of BACKGROUNDS) {
        assert.ok(vars[fg] && vars[bg], `${theme} defines --${fg} and --${bg}`);
        const ratio = contrast(parseColor(vars[fg]).rgb, parseColor(vars[bg]).rgb);
        if (ratio < AA) misses.push(`--${fg} on --${bg}: ${ratio.toFixed(2)}`);
      }
    assert.deepEqual(misses, []);
  });

  test(`${theme} theme: badge text reaches ${AA}:1 on its tint over every panel background`, () => {
    const misses = [];
    for (const [fg, tint] of BADGES)
      for (const bg of BACKGROUNDS) {
        const under = over(parseColor(vars[tint]), parseColor(vars[bg]).rgb);
        const ratio = contrast(parseColor(vars[fg]).rgb, under);
        if (ratio < AA) misses.push(`--${fg} on --${tint} over --${bg}: ${ratio.toFixed(2)}`);
      }
    assert.deepEqual(misses, []);
  });

  test(`${theme} theme: JSON literals and primary buttons are readable`, () => {
    for (const bg of BACKGROUNDS) {
      const ratio = contrast(parseColor(vars["serious-text"]).rgb, parseColor(vars[bg]).rgb);
      assert.ok(ratio >= AA, `--serious-text on --${bg}: ${ratio.toFixed(2)}`);
    }
    const button = contrast(parseColor(vars["accent-ink"]).rgb, parseColor(vars.accent).rgb);
    assert.ok(button >= AA, `--accent-ink on --accent: ${button.toFixed(2)}`);
  });
}

test("text uses the *-text tokens, not the chart and border hues", () => {
  const root = new URL("../../static/", import.meta.url);
  const sources = [
    ...readdirSync(new URL("css/", root)).map((name) => [
      `css/${name}`,
      readFileSync(new URL(`css/${name}`, root), "utf8"),
    ]),
    ...readdirSync(root)
      .filter((name) => name.endsWith(".html"))
      .map((name) => [name, readFileSync(new URL(name, root), "utf8")]),
    ...readdirSync(new URL("js/", root))
      .filter((name) => name.endsWith(".js"))
      .map((name) => [`js/${name}`, readFileSync(new URL(`js/${name}`, root), "utf8")]),
  ];
  const hue = /(?<![\w-])color\s*[:=]\s*["'`]?var\(--(series|series-2|serious|good|warning|critical|accent)\)/g;
  const found = sources.flatMap(([name, text]) => [...text.matchAll(hue)].map((m) => `${name}: ${m[0]}`));
  assert.deepEqual(found, []);
});

test("Counter's chart lines reach 3:1 on the panel in both themes, beside text in the text colors", () => {
  const read = (path) => readFileSync(new URL(`../../static/${path}`, import.meta.url), "utf8");
  const sheet = read("css/counter.css");
  const own = Object.fromEntries(
    [...sheet.matchAll(/--(chart-\d):\s*light-dark\((#\w{6}),\s*(#\w{6})\)/g)].map(([, name, light, dark]) => [
      name,
      { light, dark },
    ]),
  );
  const lines = [...sheet.matchAll(/\.series-\d\s*\{\s*--hue:\s*var\(--([\w-]+)\)/g)].map(([, name]) => name);
  assert.equal(new Set(lines).size, 5, "five lines, five colors");
  const misses = [];
  for (const [theme, vars] of Object.entries(THEMES))
    for (const name of lines) {
      const color = own[name]?.[theme] ?? vars[name];
      assert.ok(color, `${theme} defines --${name}`);
      const ratio = contrast(parseColor(color).rgb, parseColor(vars.panel).rgb);
      if (ratio < 3) misses.push(`${theme} --${name}: ${ratio.toFixed(2)}`);
    }
  assert.deepEqual(misses, []);
  assert.doesNotMatch(read("js/counter.js"), /#[0-9a-f]{6}\b|style:/i, "the script sets no colors itself");
});
