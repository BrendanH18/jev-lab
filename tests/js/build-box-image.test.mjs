import assert from "node:assert/strict";
import { test } from "node:test";
import { imageFor } from "../../static/js/build-box-image.js";

const short = { ref: "photo12" };
const long = { ref: "photo123" };
const dotted = { ref: "image.3" };
const images = [short, long, dotted];
const state = { before: short.ref, after: long.ref, frames: [{ image: dotted.ref }], "cover.image": short.ref };
const place = (instructions) => imageFor({ instructions }, state, images);

test("the preview matches literal references longest first regardless of attachment order", () => {
  assert.equal(place("Find the grinder in photo123."), long);
  assert.equal(place("Find the grinder in imageX3."), null);
  assert.equal(place("Find the grinder in image.3."), dotted);
});

test("structured instructions scan nested string values and ignore object keys", () => {
  assert.equal(place({ photo12: ["Focus here", { target: "Inspect photo123" }] }), long);
});

test("state paths, literal dotted keys, and repeated mentions can identify one picture", () => {
  assert.equal(place("Find the cup in `frames[0].image` (image.3)"), dotted);
  assert.equal(place("Find the cup in `cover.image`"), short);
  assert.equal(imageFor({ instructions: "Inspect `before.photo12`" }, { before: { photo12: long.ref } }, images), long);
  assert.equal(imageFor({ instructions: "Inspect `[0].after`" }, [state], images), long);
});

test("ambiguous and unidentified targets stay unplaced across all reference forms", () => {
  assert.equal(place("Compare `before` and `after`"), null);
  assert.equal(place("Inspect `photo12.missing`"), null);
  assert.equal(place("Inspect photo123 against `before`"), null);
  assert.equal(place({ left: ["photo123"], right: "photo12" }), null);
  assert.equal(place("Find a cup"), null);
  assert.equal(imageFor({ instructions: "Find a cup" }, {}, [short]), short);
});
