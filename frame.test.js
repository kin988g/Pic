import { test } from "node:test";
import assert from "node:assert/strict";
import { alphaBounds } from "./frame.js";
test("居中保留分离的零件、忽略透明噪点并拒绝全透明图", () => {
  const data = new Uint8ClampedArray(5 * 6 * 4);
  assert.throws(() => alphaBounds(data, 5, 6));
  data[3] = 1;
  data[4 * 6 + 3] = 255;
  data[4 * 23 + 3] = 200;
  assert.deepEqual(alphaBounds(data, 5, 6), [1, 1, 3, 4]);
});

test("大图忽略孤立单像素抠图灰尘噪点，同时完整保留分离小配件", () => {
  const w = 128;
  const h = 128;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 40; y < 90; y++) {
    for (let x = 40; x < 90; x++) {
      data[4 * (y * w + x) + 3] = 255;
    }
  }
  // Isolated faint 1px cutout dust speck at top-left
  data[4 * (3 * w + 3) + 3] = 24;
  assert.deepEqual(alphaBounds(data, w, h), [40, 40, 50, 50]);

  // Genuine 2x2 detached accessory (e.g. small screw/O-ring) must be kept
  for (let y = 100; y <= 101; y++) {
    for (let x = 95; x <= 96; x++) {
      data[4 * (y * w + x) + 3] = 220;
    }
  }
  assert.deepEqual(alphaBounds(data, w, h), [40, 40, 57, 62]);
});
