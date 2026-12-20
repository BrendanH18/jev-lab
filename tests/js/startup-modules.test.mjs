// What a page downloads before it can be used: the modules its entry imports, directly or not. Dialogs and photo
// tools load on first use (load() in static/js/dialogs.js), so nothing on that path may import them.
// Run with: node --test tests/js/startup-modules.test.mjs
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const JS = new URL("../../static/js/", import.meta.url);
const sources = Object.fromEntries(
  readdirSync(JS)
    .filter((file) => file.endsWith(".js"))
    .map((file) => [file, readFileSync(new URL(file, JS), "utf8")]),
);
// STATIC_IMPORT in jev/web/pages.py finds the modules to preload with this pattern.
const STATIC_IMPORT = /^(?:import|export)\b[^;"]*"\.\/([\w-]+\.js)";/gm;
const importsOf = (file) => [...sources[file].matchAll(STATIC_IMPORT)].map((match) => match[1]);

const ENTRIES = [
  "autopilot",
  "claims",
  "counter",
  "dispatch",
  "find",
  "index",
  "play",
  "reviews",
  "shield",
  "workbench",
];
const ON_DEMAND = ["inspector.js", "palette.js", "photo-prepare.js", "settings.js"];
function startup(entry) {
  const found = new Set([`${entry}.js`]);
  for (const file of found) for (const next of importsOf(file)) found.add(next);
  return found;
}

test("no page loads a dialog or the photo tools at startup", () => {
  for (const entry of ENTRIES) {
    const files = startup(entry);
    assert.deepEqual(
      ON_DEMAND.filter((file) => files.has(file)),
      [],
      entry,
    );
  }
  const all = Object.values(sources).join("\n");
  for (const file of ON_DEMAND) assert.ok(all.includes(`("./${file}", `), `nothing loads ${file}`);
});

test("a dialog needs only its own file, so it opens in one request and a retry can always mend it", () => {
  for (const entry of ENTRIES) {
    const files = startup(entry);
    for (const module of ON_DEMAND)
      for (const needed of importsOf(module)) assert.ok(files.has(needed), `${module} needs ${needed} on ${entry}`);
  }
});

test("every import has the form the server preloads", () => {
  for (const [file, source] of Object.entries(sources)) {
    const written = source.match(/^\s*(?:\} from|import\b.*from) /gm) || [];
    assert.equal(importsOf(file).length, written.length, file);
  }
});

test("no module turns text into HTML or code, which the security policy blocks", () => {
  const sinks =
    /\.(?:innerHTML|outerHTML|srcdoc)\b|insertAdjacentHTML|setHTMLUnsafe|parseFromString|createContextualFragment|document\.write|\beval\(|new Function\b/;
  for (const [file, source] of Object.entries(sources)) assert.doesNotMatch(source, sinks, file);
});
