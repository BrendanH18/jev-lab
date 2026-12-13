// mount() in static/js/common.js keeps keyboard focus through a redraw: the matching control in the new content
// takes focus back, or the container does when the control is gone, and redraws elsewhere leave focus alone.
// The browser flows are in tests/browser/focus-redraw.spec.mjs.
// Run with: node --test tests/js/mount-focus.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { loadChrome, makeEvent } from "./chrome-dom.mjs";

const { browser: b, common } = await loadChrome();
const { h, mount, focusLost } = common;
const doc = b.document;

function panel() {
  const el = h("div", { class: "panel" });
  b.body.append(el);
  return el;
}

test("a control with an id gets focus back after its container redraws", () => {
  const el = panel();
  mount(el, h("p", {}, "Before"), h("button", { id: "go" }, "Run"));
  el.querySelector("button").focus();
  mount(el, h("p", {}, "After"), h("button", { id: "go" }, "Running"));
  assert.equal(doc.activeElement, el.querySelector("#go"));
  assert.equal(el.hasAttribute("tabindex"), false);
  el.remove();
});

test("data-id and name with value find the same control; labels and look-alikes do not", () => {
  const el = panel();
  const rows = (ns) => ns.map((n) => h("div", {}, h("span", {}, `row ${n}`), h("button", {}, "Label is right")));
  const draw = (ns = [1, 2, 3]) =>
    mount(
      el,
      ["a", "b"].map((id) => h("button", { "data-id": id }, `Open ${id}`)),
      ["x", "y"].map((v) => h("input", { type: "radio", name: "pick", value: v })),
      h("button", {}, "Save"),
      rows(ns),
    );
  draw();
  el.querySelectorAll("button")[1].focus();
  draw();
  assert.equal(doc.activeElement.getAttribute("data-id"), "b");
  el.querySelectorAll("input")[1].focus();
  draw();
  assert.equal(doc.activeElement.value, "y");
  // A label is no identity: "Remove level 0" names the next level once level 0 is gone.
  el.querySelectorAll("button")[2].focus();
  draw();
  assert.equal(doc.activeElement, el);
  // Row 1's "Label is right" removes row 1, and a paged list brings row 4 in, so the count of look-alikes holds.
  // The same position now names row 2's button, which is a different control: the container keeps focus.
  el.querySelectorAll("button")[3].focus();
  draw([2, 3, 4]);
  assert.equal(doc.activeElement, el);
  el.remove();
});

test("a data-key follows its entry through a move and a relabel; a removed entry's key matches nothing", () => {
  const el = panel();
  const draw = (rows) =>
    mount(
      el,
      rows.map(([key, open], n) =>
        h("button", { "data-key": key, "aria-expanded": String(open) }, `${open ? "Collapse" : "Expand"} ${n}`),
      ),
    );
  draw([
    ["a", true],
    ["b", true],
  ]);
  el.querySelectorAll("button")[0].focus();
  draw([
    ["b", true],
    ["a", false],
  ]);
  assert.equal(doc.activeElement.getAttribute("data-key"), "a");
  assert.equal(doc.activeElement.textContent, "Expand 1");
  draw([["b", true]]);
  assert.equal(doc.activeElement, el);
  el.dispatchEvent(makeEvent("blur", { bubbles: false }));
  el.remove();
});

test("a text field keeps its caret when its value is unchanged", () => {
  const el = panel();
  mount(el, h("input", { name: "search", value: "coffee" }));
  const old = el.querySelector("input");
  Object.assign(old, { selectionStart: 2, selectionEnd: 4 });
  old.focus();
  const fresh = h("input", { name: "search", value: "coffee" });
  const ranges = [];
  Object.assign(fresh, { selectionStart: 6, selectionEnd: 6, setSelectionRange: (s, e) => ranges.push([s, e]) });
  mount(el, fresh);
  assert.equal(doc.activeElement, fresh);
  assert.deepEqual(ranges, [[2, 4]]);

  const changed = h("input", { name: "search", value: "tea" });
  Object.assign(changed, { setSelectionRange: (s, e) => ranges.push([s, e]) });
  fresh.focus();
  Object.assign(fresh, { selectionStart: 1, selectionEnd: 1 });
  mount(el, changed);
  assert.equal(doc.activeElement, changed);
  assert.deepEqual(ranges, [[2, 4]], "a changed value keeps the browser's own caret");
  el.remove();
});

test("focus moves to the container when the control is gone or disabled, and back when it returns", () => {
  const el = panel();
  mount(el, h("button", { id: "run" }, "Run"));
  el.querySelector("#run").focus();
  mount(el, h("button", { id: "run", disabled: true }, "Running"));
  assert.equal(doc.activeElement, el, "a disabled match is not focused");
  assert.equal(el.getAttribute("tabindex"), "-1");
  assert.equal(el.hasAttribute("data-focus-fallback"), true);
  assert.equal(focusLost(), true);
  mount(el, h("p", {}, "Still running"));
  assert.equal(doc.activeElement, el);
  mount(el, h("button", { id: "run" }, "Run"));
  assert.equal(doc.activeElement, el.querySelector("#run"), "the next redraw tries the control again");
  assert.equal(focusLost(), false);
  el.dispatchEvent(makeEvent("blur", { bubbles: false }));
  assert.equal(el.hasAttribute("tabindex"), false, "blur removes the tabindex mount added");
  assert.equal(el.hasAttribute("data-focus-fallback"), false);
  el.remove();
});

test("a fallback keeps the lost control through an enclosing redraw, and a later inner redraw returns it", () => {
  // Bulk retry: Retry disables itself (the retry panel holds focus), the whole view redraws, then the panel redraws
  // with Retry enabled again.
  const outer = panel();
  const inner = (disabled) => h("div", { id: "retry" }, h("button", { id: "retry-run", disabled }, "Retry"));
  mount(outer, inner(false));
  outer.querySelector("#retry-run").focus();
  mount(outer.querySelector("#retry"), h("button", { id: "retry-run", disabled: true }, "Running"));
  assert.equal(doc.activeElement, outer.querySelector("#retry"));
  mount(outer, inner(true));
  assert.equal(doc.activeElement, outer, "the view holds focus while Retry is still disabled");
  // A redraw inside the view that lacks the control leaves the fallback where it is.
  mount(outer.querySelector("#retry"), h("p", {}, "Still running"));
  assert.equal(doc.activeElement, outer);
  mount(outer.querySelector("#retry"), h("button", { id: "retry-run" }, "Retry"));
  assert.equal(doc.activeElement, outer.querySelector("#retry-run"));
  outer.remove();
});

test("a container that is already focusable keeps its tabindex", () => {
  const el = h("section", { tabindex: "0" });
  b.body.append(el);
  mount(el, h("button", {}, "Delete"));
  el.querySelector("button").focus();
  mount(el, h("p", {}, "Deleted"));
  assert.equal(doc.activeElement, el);
  el.dispatchEvent(makeEvent("blur", { bubbles: false }));
  assert.equal(el.getAttribute("tabindex"), "0");
  el.remove();
});

test("redraws leave focus alone when it is outside the container or on the container itself", () => {
  const el = panel();
  const other = h("button", {}, "Elsewhere");
  b.body.append(other);
  mount(el, h("button", {}, "Inside"));
  other.focus();
  mount(el, h("button", {}, "Inside"));
  assert.equal(doc.activeElement, other);
  assert.equal(el.hasAttribute("tabindex"), false);
  el.setAttribute("tabindex", "-1");
  el.focus();
  mount(el, h("button", {}, "Inside"));
  assert.equal(doc.activeElement, el);
  b.body.focus();
  mount(el, h("button", {}, "Inside"));
  assert.equal(doc.activeElement, b.body);
  el.remove();
  other.remove();
});

test("a focus handler that redraws the same container does not loop", () => {
  const el = panel();
  let draws = 0;
  const button = () => {
    const node = h("button", { id: "loop", onfocus: draw }, "Loop");
    const focus = node.focus;
    node.focus = function (options) {
      focus.call(this, options);
      this.dispatchEvent(makeEvent("focus", { bubbles: false }));
    };
    return node;
  };
  const draw = () => {
    draws++;
    if (draws < 50) mount(el, button());
  };
  mount(el, button());
  el.querySelector("#loop").focus();
  assert.ok(draws < 5, `drew ${draws} times`);
  el.remove();
});
