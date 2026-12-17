import assert from "node:assert/strict";
import test from "node:test";
import { refineEdges } from "./edge.js";

function strip(center, fg = 10, bg = 240, opacity = 255) {
  const matte = new Uint8ClampedArray(36),
    rgba = new Uint8ClampedArray(36);
  for (let i = 0; i < 9; i++) {
    const x = i % 3;
    const color = [fg, center, bg][x];
    rgba.set([color, color, color, x === 1 ? opacity : 255], i * 4);
    matte[i * 4 + 3] = [255, 128, 0][x];
  }
  const source = rgba.slice();
  refineEdges({ rgba, matte, width: 3, height: 3, rx: 1, ry: 1 });
  assert.deepEqual(rgba, source);
  for (let y = 0; y < 3; y++) {
    assert.equal(matte[y * 12 + 3], 255);
    assert.equal(matte[y * 12 + 11], 0);
  }
  return matte[19];
}

test("Refinement follows a strong edge and preserves partial coverage", () => {
  assert.ok(strip(10) > 224);
  assert.ok(strip(240) < 32);
  assert.ok(Math.abs(strip(125) - 128) <= 1);
});
test("Low contrast, unmatched colors and transparent pixels keep the original estimate", () => {
  assert.equal(strip(210, 210, 220), 128);
  assert.equal(strip(20, 100, 200), 128);
  assert.equal(strip(10, 10, 240, 125), 128);
});
