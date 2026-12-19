import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyLocalPackEntry,
  fetchLocalModelManifest,
  selectSyncPlan,
  syncLocalModels,
} from "./local-models.js";

test("classifyLocalPackEntry routes cutout, inpaint, upscale, and text-det ONNX files accurately", () => {
  const c1 = classifyLocalPackEntry({
    file: "ben2-fp16.onnx",
    bytes: 200 * 1024 * 1024,
  });
  assert.equal(c1.slot, "cutout");
  assert.equal(c1.variant, "ben2-local");

  const c2 = classifyLocalPackEntry({
    file: "birefnet-lite-fp16.onnx",
    bytes: 109 * 1024 * 1024,
  });
  assert.equal(c2.slot, "cutout");
  assert.equal(c2.variant, "birefnet-local");

  const c3 = classifyLocalPackEntry({
    file: "isnet-general-use.onnx",
    bytes: 170 * 1024 * 1024,
  });
  assert.equal(c3.slot, "cutout");
  assert.equal(c3.variant, "isnet-local");

  assert.equal(
    classifyLocalPackEntry({ file: "migan_pipeline_v2.onnx", bytes: 28e6 }).slot,
    "inpaint",
  );
  assert.equal(
    classifyLocalPackEntry({ file: "realesr-general-x4v3.onnx", bytes: 4.8e6 }).slot,
    "upscale",
  );
  assert.equal(
    classifyLocalPackEntry({ file: "ch_PP-OCRv4_det_infer.onnx", bytes: 4.5e6 }).slot,
    "text-det",
  );
  assert.equal(
    classifyLocalPackEntry({ file: "readme.txt", bytes: 100 }),
    null,
  );
});

test("selectSyncPlan orders IS-Net first and picks compact models per engine slot", () => {
  const entries = [
    { file: "birefnet-hr-matting-fp16.onnx", bytes: 450e6 },
    { file: "ben2-fp16.onnx", bytes: 209e6 },
    { file: "isnet-general-use.onnx", bytes: 170e6 },
    { file: "lama_fp32.onnx", bytes: 198e6 },
    { file: "migan_pipeline_v2.onnx", bytes: 28e6 },
    { file: "realesr-general-x4v3.onnx", bytes: 4.6e6 },
    { file: "ch_PP-OCRv4_det_infer.onnx", bytes: 4.5e6 },
  ]
    .map(classifyLocalPackEntry)
    .filter(Boolean);

  const fullPlan = selectSyncPlan(entries, { gpu: { f16: true } });
  // 2048px BiRefNet-HR is reserved for RTX 3090 sidecar and excluded from browser Cache Storage sync
  assert.equal(
    fullPlan.some((x) => x.variant === "birefnet-hr-local"),
    false,
  );
  assert.equal(fullPlan[0].file, "isnet-general-use.onnx");
  assert.equal(fullPlan[1].file, "ben2-fp16.onnx");
  assert.equal(
    fullPlan.find((x) => x.slot === "inpaint").file,
    "migan_pipeline_v2.onnx",
  );
  assert.equal(
    fullPlan.find((x) => x.slot === "upscale").file,
    "realesr-general-x4v3.onnx",
  );
  assert.equal(
    fullPlan.find((x) => x.slot === "text-det").file,
    "ch_PP-OCRv4_det_infer.onnx",
  );

  // Without f16 GPU, optional skipFp16WithoutGpu skips fp16-only cutouts cleanly
  const cpuPlan = selectSyncPlan(entries, {
    gpu: null,
    skipFp16WithoutGpu: true,
  });
  assert.equal(
    cpuPlan.some((x) => x.file === "ben2-fp16.onnx"),
    false,
  );
  assert.equal(
    cpuPlan.some((x) => x.file === "isnet-general-use.onnx"),
    true,
  );
});

test("fetchLocalModelManifest and syncLocalModels handle missing endpoint and load files through slot loaders", async () => {
  const empty = await fetchLocalModelManifest(async () => ({ ok: false }));
  assert.deepEqual(empty, []);

  const mockEntries = [
    classifyLocalPackEntry({
      file: "realesr-general-x4v3.onnx",
      bytes: 4.6e6,
      url: "/__local-models/realesr-general-x4v3.onnx",
    }),
    classifyLocalPackEntry({
      file: "ch_PP-OCRv4_det_infer.onnx",
      bytes: 4.5e6,
      url: "/__local-models/ch_PP-OCRv4_det_infer.onnx",
    }),
  ];
  const seen = [];
  const res = await syncLocalModels({
    entries: mockEntries,
    fetchImpl: async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([0x08, 0x07, 0x12, 0x04]).buffer,
    }),
    loaders: {
      upscale: async (file) => seen.push(["upscale", file.name, file.size]),
      "text-det": async (file) => seen.push(["text-det", file.name, file.size]),
    },
  });
  assert.equal(res.loaded.length, 2);
  assert.equal(res.failed.length, 0);
  assert.deepEqual(seen, [
    ["upscale", "realesr-general-x4v3.onnx", 4],
    ["text-det", "ch_PP-OCRv4_det_infer.onnx", 4],
  ]);
});
