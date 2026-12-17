import test from "node:test";
import assert from "node:assert/strict";
import { normalizeLayers, drawLayers } from "./layers.js";
test("layer settings sanitize fractions and reject remote images", () => {
  assert.deepEqual(normalizeLayers(), []);
  const [l] = normalizeLayers([
    null,
    { type: "bogus" },
    { type: "image", src: "https://bad/", width: 2, x: -1 },
  ]);
  assert.equal(l.src, "");
  assert.equal(l.width, 1);
  assert.equal(l.x, 0);
});
test("layer order, field substitution, visibility, hit boxes", async () => {
  const ops = [],
    boxes = {};
  const ctx = {
    save() {},
    restore() {},
    fillRect() {
      ops.push("rect");
    },
    fillText(str) {
      ops.push(str);
    },
    measureText() {
      return { width: 20 };
    },
  };
  await drawLayers(
    ctx,
    100,
    [
      { type: "shape" },
      { type: "text", visible: false },
      { type: "text", text: "{SKU}" },
    ],
    (str) => str.replace("{SKU}", "A012"),
    boxes,
  );
  assert.deepEqual(ops, ["rect", "A012"]);
  assert.deepEqual(boxes.extra2, [40, 47, 20, 6]);
  assert.equal(boxes.extra1, undefined);
});
