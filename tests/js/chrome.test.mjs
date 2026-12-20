// Keyboard shortcuts and command registration (static/js/chrome.js), through real key events on a stand-in browser.
// Run with: node --test tests/js/chrome.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { startChrome } from "./chrome-dom.mjs";

const { browser: b, chrome } = await startChrome({ path: "/find" });

// Whether a command with the shortcut `keys` runs for this key event.
function runs(keys, key, fields = {}, target = b.body) {
  let ran = false;
  const release = chrome.registerCommands("test", [
    {
      id: "test",
      title: "Test",
      keys,
      run: () => {
        ran = true;
      },
    },
  ]);
  const event = b.key(key, fields, target);
  release();
  assert.equal(event.defaultPrevented, ran, "only a shortcut that runs stops the browser's own");
  return ran;
}

test("a shortcut needs exactly its modifiers, and Mod is Ctrl or Cmd", () => {
  assert.equal(runs("Mod+J", "j", { ctrlKey: true }), true);
  assert.equal(runs("Mod+Shift+J", "J", { metaKey: true, shiftKey: true }), true);
  assert.equal(runs("Mod+J", "j"), false);
  assert.equal(runs("Mod+J", "j", { ctrlKey: true, altKey: true }), false);
  assert.equal(runs("Ctrl+J", "j", { metaKey: true }), false);
  assert.equal(runs("Alt+PageDown", "PageDown", { altKey: true }), true);
  for (const invalid of ["", "Ctrl", "Other+J", null, undefined]) assert.equal(runs(invalid, "j"), false);
});

test("Option on a Mac matches the physical key, and a symbol matches whatever Shift state types it", () => {
  const option = { altKey: true, shiftKey: true };
  assert.equal(runs("Alt+Shift+N", "˜", { ...option, code: "KeyN" }), true);
  assert.equal(runs("Alt+Shift+N", "˜", { ...option, code: "KeyM" }), false);
  assert.equal(runs("Alt+2", "™", { altKey: true, code: "Digit2" }), true);
  assert.equal(runs("]", "]", { shiftKey: true }), true);
  assert.equal(runs("]", "]", { shiftKey: true, altKey: true }), false);
});

test("typing swallows shortcuts that have no Ctrl, Cmd or Alt", () => {
  for (const tag of ["input", "textarea", "select"]) {
    const field = b.document.createElement(tag);
    b.body.append(field);
    assert.equal(runs("J", "j", {}, field), false, tag);
    assert.equal(runs("Alt+J", "j", { altKey: true }, field), true, tag);
    field.remove();
  }
  const editor = b.document.createElement("div");
  editor.isContentEditable = true;
  b.body.append(editor);
  assert.equal(runs("J", "j", {}, editor), false);
  editor.remove();
  assert.equal(runs("J", "j", {}, b.find("#key-pill")), true);
});

test("the first available command with the shortcut runs, and a failing check hides a command", () => {
  const ran = [];
  const command = (id, when) => ({ id, title: id, keys: "J", when, run: () => ran.push(id) });
  const fail = () => {
    throw new Error("Offline.");
  };
  const commands = [command("off", () => false), command("broken", fail), command("on"), command("later")];
  const release = chrome.registerCommands("test", commands);
  b.key("j");
  release();
  assert.deepEqual(ran, ["on"]);
  assert.deepEqual(commands.filter(chrome.commandAvailable), commands.slice(2));
});
