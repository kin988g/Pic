import { test } from "node:test";
import assert from "node:assert/strict";
import {
  alphaFrom,
  backend,
  identify,
  normalizeModel,
  pick,
  recommend,
  tensorData,
  variants,
} from "./model-spec.js";

test("旧项目的完整版开关迁移为模型选项，未知值退回轻量版", () => {
  assert.equal(normalizeModel({ full: true }), "u2net");
  assert.equal(normalizeModel({ full: false }), "lite");
  assert.equal(normalizeModel({}), "lite");
  assert.equal(normalizeModel(undefined), "lite");
  assert.equal(normalizeModel({ model: "rmbg", full: true }), "rmbg");
  assert.equal(normalizeModel({ model: "toString" }), "lite");
});

test("模型文件按大小和 SHA-256 识别，不看文件名", () => {
  const v = variants["rmbg-fp16"];
  assert.equal(identify(v.bytes, v.sha256), "rmbg-fp16");
  assert.equal(identify(v.bytes, variants["rmbg-fp32"].sha256), undefined);
  assert.equal(identify(1, v.sha256), undefined);
});

test("量化版固定在 CPU，fp16 需要 shader-f16 才用 WebGPU", () => {
  assert.equal(backend("rmbg-int8", { f16: true }), "wasm");
  assert.equal(backend("rmbg-fp16", { f16: true }), "webgpu");
  assert.equal(backend("rmbg-fp16", { f16: false }), "wasm");
  assert.equal(backend("rmbg-fp32", { f16: false }), "webgpu");
  assert.equal(backend("rmbg-fp32", null), "wasm");
});

test("按设备推荐下载版本，并从已有文件中挑选最合适的", () => {
  assert.equal(recommend({ f16: true }), "rmbg-fp16");
  assert.equal(recommend({ f16: false }), "rmbg-fp32");
  assert.equal(recommend(null), "rmbg-int8");
  assert.equal(pick(["rmbg-int8", "rmbg-fp32"], { f16: true }), "rmbg-fp32");
  assert.equal(pick(["rmbg-fp16", "rmbg-int8"], null), "rmbg-int8");
  assert.equal(pick(["u2net"], { f16: true }), undefined);
});

test("RMBG 输入为 x/255-0.5 的平面 RGB，U²-Net 沿用 ImageNet 归一化", () => {
  const rgba = new Uint8ClampedArray([255, 0, 51, 255, 0, 255, 102, 255]);
  const r = tensorData(rgba, 1, "rmbg").slice(0, 3);
  assert.deepEqual(
    [...r].map((x) => +x.toFixed(3)),
    [0.5, -0.5, -0.3],
  );
  const planar = tensorData(new Uint8ClampedArray(16).fill(255), 2, "rmbg");
  assert.equal(planar.length, 12);
  assert.ok(planar.every((x) => x === 0.5));
  const u = tensorData(rgba.slice(0, 4), 1, "lite");
  assert.ok(Math.abs(u[0] - (1 - 0.485) / 0.229) < 1e-6);
  assert.ok(Math.abs(u[1] - (0 - 0.456) / 0.224) < 1e-6);
});

test("输出拉伸到 0–255，无前景差异时报错", () => {
  assert.deepEqual(
    [...alphaFrom(new Float32Array([0.2, 0.6, 1]))],
    [0, 128, 255],
  );
  assert.throws(() => alphaFrom(new Float32Array([0.5, 0.5])), /主体/);
});
