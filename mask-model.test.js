import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeMask,
  strokeLimit,
  pointLimit,
  toPlanarRGB,
  toMask,
  resolveMattingIO,
  resizeSquareRGBA,
  resizeAlphaMap,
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

test("resolveMattingIO 自动探测固定输入分辨率并从多输出图中准确选择最终 mask 输出", () => {
  // 1. Community 512x512 BiRefNet-lite with deep-supervision side outputs
  const biSession = {
    inputNames: ["input_image"],
    outputNames: ["side_1", "side_2", "side_3", "output_image"],
    inputMetadata: { input_image: { shape: [1, 3, 512, 512] } },
    outputMetadata: {
      side_1: { shape: [1, 1, 64, 64] },
      side_2: { shape: [1, 1, 128, 128] },
      side_3: { shape: [1, 1, 256, 256] },
      output_image: { shape: [1, 1, 512, 512] },
    },
  };
  const biIO = resolveMattingIO(biSession, 1024);
  assert.equal(biIO.inputName, "input_image");
  assert.equal(biIO.outputName, "output_image");
  assert.equal(biIO.inferWidth, 512);
  assert.equal(biIO.inferHeight, 512);

  // 2. IS-Net style d0..d6 outputs -> selects d0
  const isnetSession = {
    inputNames: ["input"],
    outputNames: ["d0", "d1", "d2", "d3", "d4", "d5", "d6"],
    inputMetadata: { input: { shape: ["batch", 3, 1024, 1024] } },
  };
  const isIO = resolveMattingIO(isnetSession, 1024);
  assert.equal(isIO.outputName, "d0");
  assert.equal(isIO.inferWidth, 1024);

  // 3. BEN2 / BiRefNet export with explicit 'alpha' output name & dynamic input
  const benSession = {
    inputNames: ["img"],
    outputNames: ["aux", "alpha"],
    inputMetadata: { img: { shape: [1, 3, "H", "W"] } },
  };
  const benIO = resolveMattingIO(benSession, 1024);
  assert.equal(benIO.outputName, "alpha");
  assert.equal(benIO.inferWidth, 1024);
  assert.equal(benIO.inferHeight, 1024);

  // 4. Resize helpers preserve uniform color and alpha cleanly
  const solid = new Uint8ClampedArray(4 * 4 * 4);
  for (let i = 0; i < 16; i++) {
    solid[i * 4] = 120;
    solid[i * 4 + 1] = 180;
    solid[i * 4 + 2] = 60;
    solid[i * 4 + 3] = 255;
  }
  const resized = resizeSquareRGBA(solid, 4, 4, 2, 2);
  assert.equal(resized.length, 16);
  assert.deepEqual([...resized.slice(0, 4)], [120, 180, 60, 255]);

  const alpha4 = new Uint8ClampedArray(16).fill(200);
  const alpha8 = resizeAlphaMap(alpha4, 4, 4, 8, 8);
  assert.equal(alpha8.length, 64);
  assert.ok(alpha8.every((v) => v === 200));
});
