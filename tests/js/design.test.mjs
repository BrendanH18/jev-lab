// The rules in docs/design.md that a test can read from the source: pages carry no inline styles (the Content
// Security Policy blocks them), and stylesheets take their text sizes and radii from the tokens.
// Run with: node --test tests/js/design.test.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const root = new URL("../../static/", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const pages = readdirSync(root).filter((name) => name.endsWith(".html"));
const html = [...pages, ...readdirSync(new URL("partials/", root)).map((name) => `partials/${name}`)];
const sheets = readdirSync(new URL("css/", root)).filter((name) => name.endsWith(".css"));

test("no page has a <style> block or a style attribute", () => {
  assert.ok(pages.length > 0);
  const found = html.flatMap((name) => [...read(name).matchAll(/<style\b|\sstyle=/g)].map((m) => `${name}: ${m[0]}`));
  assert.deepEqual(found, []);
});

test("every page loads app.css and then its own stylesheet", () => {
  for (const name of pages) {
    const page = name.replace(".html", "");
    const links = [...read(name).matchAll(/<link rel="stylesheet" href="\/css\/([^"]+)">/g)].map((m) => m[1]);
    assert.deepEqual(links, ["app.css", `${page}.css`], name);
    assert.ok(existsSync(new URL(`css/${page}.css`, root)), `css/${page}.css exists`);
  }
});

test("text sizes and radii come from the tokens", () => {
  const found = [];
  for (const name of sheets)
    for (const [, property, value] of read(`css/${name}`).matchAll(
      /(?<![\w-])(font-size|font|border-radius):\s*([^;}]+)/g,
    )) {
      const allowed =
        property === "border-radius"
          ? /^(var\(--radius(-sm)?\)|999px|50%|0|[ 0]|var\(--radius\))+$/.test(value)
          : !/(?<![\w.-])\d*\.?\d+(px|rem|pt)/.test(value);
      // The one result number above the scale, which docs/design.md allows.
      if (!allowed && !(name === "shield.css" && value === "44px")) found.push(`${name}: ${property}: ${value}`);
    }
  assert.deepEqual(found, []);
});

test("nothing is set in uppercase", () => {
  assert.deepEqual(
    sheets.filter((name) => /text-transform:\s*uppercase/.test(read(`css/${name}`))),
    [],
  );
});

test("scripts set a style only to values computed at run time", () => {
  const found = [];
  const fixed = /^(?:"[^"]*"|'[^']*'|`[^`$]*`|-?[\d.]+)$/;
  for (const name of readdirSync(new URL("js/", root)).filter((file) => file.endsWith(".js"))) {
    const code = read(`js/${name}`);
    for (const [, body] of code.matchAll(/\bstyle: \{([^{}]*(?:\$\{[^}]*\}[^{}]*)*)\}/g))
      for (const [, property, value] of body.matchAll(/([\w-]+):\s*((?:`[^`]*`|"[^"]*"|\([^)]*\)|[^,`"(])+)/g))
        if (fixed.test(value.trim())) found.push(`${name}: ${property}: ${value.trim()}`);
    // "auto" clears a height so that the text can be measured.
    for (const [, property, value] of code.matchAll(/\.style\.(\w+) = ([^;\n]+);/g))
      if (fixed.test(value.trim()) && value !== '"auto"') found.push(`${name}: ${property} = ${value.trim()}`);
  }
  assert.deepEqual(found, []);
});
