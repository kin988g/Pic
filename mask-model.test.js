import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeMask,
  strokeLimit,
  pointLimit,
  toPlanarRGB,
  toMask,
} from "./mask-model.js";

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

test("toPlanarRGB 支持 centered 与 imagenet 平面归一化", () => {
  // 2x2 image
  const rgba = new Uint8ClampedArray([
    255, 0, 51, 255,
    128, 64, 32, 255,
    0, 255, 102, 255,
    51, 102, 204, 255,
  ]);
  const centered = toPlanarRGB(rgba, 2, "centered");
  assert.equal(centered.length, 12);
  assert.ok(Math.abs(centered[0] - 0.5) < 1e-6);
  assert.ok(Math.abs(centered[4] - -0.5) < 1e-6);
  assert.ok(Math.abs(centered[8] - (51 / 255 - 0.5)) < 1e-6);

  const imagenet = toPlanarRGB(rgba, 2, "imagenet");
  assert.equal(imagenet.length, 12);
  assert.ok(Math.abs(imagenet[1] - (128 / 255 - 0.485) / 0.229) < 1e-6);
  assert.ok(Math.abs(imagenet[5] - (64 / 255 - 0.456) / 0.224) < 1e-6);
  assert.ok(Math.abs(imagenet[9] - (32 / 255 - 0.406) / 0.225) < 1e-6);

  assert.throws(() => toPlanarRGB(rgba, 2, "unknown"), /归一化/);
});

test("toMask 对裸 logits 自动应用 sigmoid 还原平滑软边，并保持 [0, 1] 概率输出精确线性行为", () => {
  // 1. Standard [0, 1] probability output must keep exact linear min-max mapping.
  assert.deepEqual(
    [...toMask(new Float32Array([0.2, 0.6, 1.0]))],
    [0, 128, 255],
  );
  // Slight numerical jitter near [0, 1] should not trigger sigmoid.
  const jitter = toMask(new Float32Array([-0.01, 0.5, 1.01]));
  assert.deepEqual([...jitter], [0, 128, 255]);

  // 2. Unbounded logits (negative to positive, e.g. BiRefNet / IS-Net raw logits)
  // trigger automatic sigmoid before min-max stretching.
  const logits = new Float32Array([-6, -1, 0, 1, 6]);
  const autoMask = toMask(logits);
  const linearMask = toMask(logits, undefined, { applySigmoid: false });
  // Linear stretching pushes -1 -> 106 and +1 -> 149 (washed-out grey halo).
  assert.deepEqual([...linearMask], [0, 106, 128, 149, 255]);
  // Sigmoid compresses -1 to ~68 and +1 to ~187 for crisp foreground/background separation with smooth soft edge.
  assert.equal(autoMask[0], 0);
  assert.ok(
    Math.abs(autoMask[2] - 128) <= 1,
    `expected midpoint ~127-128, got ${autoMask[2]}`,
  );
  assert.equal(autoMask[4], 255);
  assert.ok(
    autoMask[1] < 80 && autoMask[1] > 55,
    `expected sigmoid soft-edge ~68, got ${autoMask[1]}`,
  );
  assert.ok(
    autoMask[3] > 175 && autoMask[3] < 200,
    `expected sigmoid soft-edge ~187, got ${autoMask[3]}`,
  );

  // Also triggers when min < 0 and max > 2 even if min >= -1.
  const asymmetricLogits = new Float32Array([-0.5, 0.5, 4.0]);
  const asymAuto = toMask(asymmetricLogits);
  const asymLinear = toMask(asymmetricLogits, undefined, {
    applySigmoid: false,
  });
  assert.notEqual(asymAuto[1], asymLinear[1]);
  assert.ok(asymAuto[1] > asymLinear[1]);

  // Respects size truncation and throws on flat masks.
  const oversized = new Float32Array([0, 0.5, 1, 0.2, 99]);
  assert.equal(toMask(oversized, 2).length, 4);
  assert.throws(() => toMask(new Float32Array([0.5, 0.5, 0.5])), /主体/);
});
