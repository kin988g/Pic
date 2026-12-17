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
import { drawTitle } from "./layers.js";
import { snap } from "./layout.js";
test("wrap fields and center the multiline title with cover", () => {
  const lines = [];
  const ctx = {
    measureText: (t) => ({ width: t.length * 20 }),
    fillText: (t) => lines.push(t),
    fillRect() {},
  };
  drawTitle(
    ctx,
    100,
    { font: 5, pos: "顶部", cover: true },
    "AB CD EFGH",
    (_, ...rect) => rect,
  );
  assert.deepEqual(lines, ["AB", "CD", "EFGH"]);
});
test("snap near edges, center or bypass", () => {
  assert.equal(snap(0.505, 0.2, 400, false), 0.5);
  assert.equal(snap(0.903, 0.2, 400, false), 0.9);
  assert.equal(snap(0.505, 0.2, 400, true), 0.505);
});
test("rotated shape bounding box", async () => {
  const boxes = {};
  const ctx = {
    save() {},
    restore() {},
    fillRect() {},
    translate() {},
    rotate() {},
  };
  await drawLayers(
    ctx,
    100,
    [{ type: "shape", rotation: 90, width: 0.3, height: 0.1 }],
    (s) => s,
    boxes,
  );
  assert.deepEqual(boxes.extra0.map(Math.round), [45, 35, 10, 30]);
});
