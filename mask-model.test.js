import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeMask, strokeLimit, pointLimit } from "./mask-model.js";
test("蒙版修复不接受损坏笔迹，坐标、羽化、笔径限制在画布范围内", () => {
  const bad = { tool: "cut", points: [[0, 0]], diameter: 0.03 };
  const good = {
    tool: "restore",
    points: [null, [NaN, 2], [-1, 2]],
    diameter: 10,
    feather: -3,
  };
  assert.deepEqual(normalizeMask([null, bad, good]), [
    { tool: "restore", points: [[0, 1]], diameter: 0.5, feather: 0 },
  ]);
  assert.deepEqual(normalizeMask({}), []);
});
test("笔迹点数及笔划数量不超过上限", () => {
  const s = { tool: "erase", diameter: 0.2, points: [[0.1, 0.2]] };
  assert.equal(
    normalizeMask(Array(strokeLimit + 3).fill(s)).length,
    strokeLimit,
  );
  assert.equal(
    normalizeMask([{ ...s, points: Array(pointLimit + 3).fill([0, 0]) }])[0]
      .points.length,
    pointLimit,
  );
});
