import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LOCAL_MODEL_MAX_BYTES,
  LOCAL_MODEL_MIN_BYTES,
  alphaFrom,
  backend,
  classifyLocalModel,
  identify,
  isValidOnnxHeader,
  models,
  normalizeModel,
  pick,
  recommend,
  tensorData,
  variants,
} from "./model-spec.js";

test("旧项目的完整版开关迁移为模型选项，支持可商用高精度模型，未知值退回轻量版", () => {
  assert.equal(normalizeModel({ full: true }), "u2net");
  assert.equal(normalizeModel({ full: false }), "lite");
  assert.equal(normalizeModel({}), "lite");
  assert.equal(normalizeModel(undefined), "lite");
  assert.equal(normalizeModel({ model: "rmbg", full: true }), "rmbg");
  assert.equal(normalizeModel({ model: "isnet" }), "isnet");
  assert.equal(normalizeModel({ model: "birefnet" }), "birefnet");
  assert.equal(normalizeModel({ model: "toString" }), "lite");
});

test("模型元数据完整标注尺寸、归一化方式与商业许可合规属性", () => {
  assert.equal(models.lite.commercial, true);
  assert.equal(models.lite.license, "Apache-2.0");
  assert.equal(models.u2net.commercial, true);
  assert.equal(models.u2net.license, "Apache-2.0");
  assert.equal(models.rmbg.commercial, false);
  assert.equal(models.rmbg.license, "bria-rmbg-1.4");
  assert.equal(models.rmbg.size, 1024);

  assert.equal(models.isnet.size, 1024);
  assert.equal(models.isnet.license, "Apache-2.0");
  assert.equal(models.isnet.commercial, true);
  assert.equal(models.isnet.norm, "centered");

  assert.equal(models.birefnet.size, 1024);
  assert.equal(models.birefnet.license, "MIT");
  assert.equal(models.birefnet.commercial, true);
  assert.equal(models.birefnet.norm, "imagenet");
});

test("模型文件按大小和 SHA-256 识别，不看文件名", () => {
  const v = variants["rmbg-fp16"];
  assert.equal(identify(v.bytes, v.sha256), "rmbg-fp16");
  assert.equal(identify(v.bytes, variants["rmbg-fp32"].sha256), undefined);
  assert.equal(identify(1, v.sha256), undefined);
});

test("classifyLocalModel 优先精确匹配官方哈希，并按文件名与安全体积识别可商用本地 ONNX", () => {
  const rmbg = variants["rmbg-fp16"];
  const u2 = variants.u2net;
  // Exact hash match works regardless of file name.
  assert.equal(
    classifyLocalModel("renamed-mirror.bin", rmbg.bytes, rmbg.sha256),
    "rmbg-fp16",
  );
  assert.equal(
    classifyLocalModel("u2net_copy.onnx", u2.bytes, u2.sha256),
    "u2net",
  );

  // Commercial local IS-Net and BiRefNet files within 10 MiB .. 600 MiB.
  const isnetSize = 176 * 1024 * 1024;
  const birefSize = 214 * 1024 * 1024;
  assert.equal(
    classifyLocalModel("isnet-general-use.onnx", isnetSize),
    "isnet-local",
  );
  assert.equal(
    classifyLocalModel("C:\\weights\\IS_Net_fp16.ONNX", LOCAL_MODEL_MIN_BYTES),
    "isnet-local",
  );
  assert.equal(
    classifyLocalModel("BiRefNet-lite-2K.onnx", birefSize),
    "birefnet-local",
  );
  assert.equal(
    classifyLocalModel(
      "/opt/models/birefnet_general.onnx",
      LOCAL_MODEL_MAX_BYTES,
    ),
    "birefnet-local",
  );

  // Reject non-.onnx files, out-of-range sizes, or unrecognized names.
  assert.equal(
    classifyLocalModel("isnet-general-use.onnx.txt", isnetSize),
    undefined,
  );
  assert.equal(classifyLocalModel("birefnet.pt", birefSize), undefined);
  assert.equal(
    classifyLocalModel("isnet-general-use.onnx", LOCAL_MODEL_MIN_BYTES - 1),
    undefined,
  );
  assert.equal(
    classifyLocalModel("birefnet-lite.onnx", LOCAL_MODEL_MAX_BYTES + 1),
    undefined,
  );
  assert.equal(classifyLocalModel("isnet.onnx", 1024), undefined);
  assert.equal(classifyLocalModel("random-model.onnx", isnetSize), undefined);
  assert.equal(classifyLocalModel("", isnetSize), undefined);
});

test("isValidOnnxHeader 校验 ONNX protobuf 文件头并拒绝伪造或损坏文件", () => {
  // Real ONNX header (ir_version=6, producer_name="pytorch").
  const valid = new Uint8Array([
    0x08, 0x06, 0x12, 0x07, 0x70, 0x79, 0x74, 0x6f, 0x72, 0x63, 0x68,
  ]);
  assert.equal(isValidOnnxHeader(valid), true);

  assert.equal(isValidOnnxHeader(new Uint8Array(32)), false);
  assert.equal(
    isValidOnnxHeader(new TextEncoder().encode("<html>404 Not Found</html>")),
    false,
  );
  assert.equal(
    isValidOnnxHeader(new TextEncoder().encode('{"error": "bad"}')),
    false,
  );
  assert.equal(
    isValidOnnxHeader(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])),
    false,
  );
  assert.equal(
    isValidOnnxHeader(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    false,
  );
  assert.equal(isValidOnnxHeader(new Uint8Array([0x08, 0x06])), false);
});

test("量化版固定在 CPU，fp16 需要 shader-f16 才用 WebGPU，本地可商用模型支持 WebGPU", () => {
  assert.equal(backend("rmbg-int8", { f16: true }), "wasm");
  assert.equal(backend("rmbg-fp16", { f16: true }), "webgpu");
  assert.equal(backend("rmbg-fp16", { f16: false }), "wasm");
  assert.equal(backend("rmbg-fp32", { f16: false }), "webgpu");
  assert.equal(backend("rmbg-fp32", null), "wasm");
  assert.equal(backend("isnet-local", { f16: false }), "webgpu");
  assert.equal(backend("isnet-local", null), "wasm");
  assert.equal(backend("birefnet-local", { f16: true }), "webgpu");
  assert.equal(backend("birefnet-local", null), "wasm");
});

test("按设备推荐下载版本，并从已有文件中挑选最合适的", () => {
  assert.equal(recommend({ f16: true }), "rmbg-fp16");
  assert.equal(recommend({ f16: false }), "rmbg-fp32");
  assert.equal(recommend(null), "rmbg-int8");
  assert.equal(pick(["rmbg-int8", "rmbg-fp32"], { f16: true }), "rmbg-fp32");
  assert.equal(pick(["rmbg-fp16", "rmbg-int8"], null), "rmbg-int8");
  assert.equal(pick(["u2net"], { f16: true }), undefined);
  assert.equal(
    pick(["isnet-local", "rmbg-fp16"], { f16: true }, "isnet"),
    "isnet-local",
  );
  assert.equal(
    pick(["birefnet-local", "isnet-local"], null, "birefnet"),
    "birefnet-local",
  );
  assert.equal(pick(["rmbg-fp16"], { f16: true }, "birefnet"), undefined);
  assert.equal(
    pick(["ben2-local", "birefnet-local"], { f16: true }, "ben2"),
    "ben2-local",
  );
  assert.equal(pick(["birefnet-local"], { f16: true }, "ben2"), undefined);
});

test("BEN2 可商用模型槽位支持文件名识别、5MiB+ 量化体积、ImageNet 归一化与 WebGPU 推理", () => {
  assert.equal(models.ben2.size, 1024);
  assert.equal(models.ben2.commercial, true);
  assert.equal(models.ben2.license, "MIT");
  assert.equal(models.ben2.norm, "imagenet");
  assert.equal(variants["ben2-local"].model, "ben2");
  assert.equal(variants["ben2-local"].commercial, true);
  assert.equal(variants["ben2-local"].local, true);
  assert.equal(backend("ben2-local", { f16: false }), "webgpu");
  assert.equal(backend("ben2-local", null), "wasm");
  assert.equal(
    classifyLocalModel("BEN2_Base.onnx", 190 * 1024 * 1024),
    "ben2-local",
  );
  assert.equal(
    classifyLocalModel("ben-2-int8.onnx", 6 * 1024 * 1024),
    "ben2-local",
  );
  assert.equal(
    classifyLocalModel("ben2.onnx", 2 * 1024 * 1024),
    undefined,
  );
  assert.equal(normalizeModel({ model: "ben2" }), "ben2");

  // BiRefNet-HR 2K flagship model (MIT, 2048px)
  assert.equal(models["birefnet-hr"].size, 2048);
  assert.equal(models["birefnet-hr"].license, "MIT");
  assert.equal(models["birefnet-hr"].commercial, true);
  assert.equal(
    classifyLocalModel("birefnet-hr-matting-fp16.onnx", 450 * 1024 * 1024),
    "birefnet-hr-local",
  );
  assert.equal(normalizeModel({ model: "birefnet-hr" }), "birefnet-hr");

  const px = new Uint8ClampedArray([128, 64, 32, 255]);
  const ben = tensorData(px, 1, "ben2");
  const bi = tensorData(px, 1, "birefnet");
  assert.deepEqual([...ben], [...bi]);
});

test("RMBG/IS-Net 输入为 x/255-0.5 的平面 RGB，BiRefNet/U²-Net 沿用 ImageNet 归一化", () => {
  const rgba = new Uint8ClampedArray([255, 0, 51, 255, 0, 255, 102, 255]);
  const r = tensorData(rgba, 1, "rmbg").slice(0, 3);
  assert.deepEqual(
    [...r].map((x) => +x.toFixed(3)),
    [0.5, -0.5, -0.3],
  );
  const isnet = tensorData(rgba, 1, "isnet").slice(0, 3);
  assert.deepEqual(
    [...isnet].map((x) => +x.toFixed(3)),
    [0.5, -0.5, -0.3],
  );
  const planar = tensorData(new Uint8ClampedArray(16).fill(255), 2, "rmbg");
  assert.equal(planar.length, 12);
  assert.ok(planar.every((x) => x === 0.5));
  const u = tensorData(rgba.slice(0, 4), 1, "lite");
  assert.ok(Math.abs(u[0] - (1 - 0.485) / 0.229) < 1e-6);
  assert.ok(Math.abs(u[1] - (0 - 0.456) / 0.224) < 1e-6);

  // BiRefNet uses fixed /255 ImageNet normalization rather than /peak.
  const dimPixel = new Uint8ClampedArray([128, 64, 32, 255]);
  const bi = tensorData(dimPixel, 1, "birefnet");
  assert.ok(Math.abs(bi[0] - (128 / 255 - 0.485) / 0.229) < 1e-6);
  assert.ok(Math.abs(bi[1] - (64 / 255 - 0.456) / 0.224) < 1e-6);
  assert.ok(Math.abs(bi[2] - (32 / 255 - 0.406) / 0.225) < 1e-6);
});

test("输出拉伸到 0–255，无前景差异时报错", () => {
  assert.deepEqual(
    [...alphaFrom(new Float32Array([0.2, 0.6, 1]))],
    [0, 128, 255],
  );
  assert.throws(() => alphaFrom(new Float32Array([0.5, 0.5])), /主体/);
});
