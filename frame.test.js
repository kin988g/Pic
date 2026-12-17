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
