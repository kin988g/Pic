import { detectGPU } from "./model-spec.js";
import {
  cropRgba,
  decodeInpaintTensor,
  padRgbaAndMaskToAlign,
  resizeMask,
  resizeRGBA,
  resolveInpaintModelSpec,
} from "./inpaint-codec.js";
import * as ort from "onnxruntime-web/webgpu";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

const gpuPromise = detectGPU();
let gpuFailed = false;
let current = null; // { key, device, session, spec }

async function releaseSession() {
  if (!current) return;
  const session = current.session;
  current = null;
  try {
    await session.release();
  } catch {
    // Best-effort GPU/WASM session release.
  }
}

async function openSession(modelKey, weights, fileName, device) {
  if (current?.key === modelKey && current.device === device) return current;
  await releaseSession();
  const bytes = new Uint8Array(await weights.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [device],
  });
  const spec = resolveInpaintModelSpec(session);
  current = { key: modelKey, device, session, spec };
  return current;
}

async function runInference(engine, rgba, mask, width, height) {
  const { session, spec } = engine;
  const hasFixed = Boolean(spec.fixedWidth || spec.fixedHeight);
  const targetW = spec.fixedWidth || width;
  const targetH = spec.fixedHeight || height;
  const baseRgba = resizeRGBA(rgba, width, height, targetW, targetH);
  const baseMask = resizeMask(mask, width, height, targetW, targetH);

  // Dynamic-size FFC/UNet models (e.g. dynamic LaMa) require dims divisible by 8.
  const padded = hasFixed
    ? { rgba: baseRgba, mask: baseMask, pw: targetW, ph: targetH }
    : padRgbaAndMaskToAlign(baseRgba, baseMask, targetW, targetH, 8);
  const inRgba = padded.rgba;
  const inMask = padded.mask;
  const runW = padded.pw;
  const runH = padded.ph;
  const pixels = runW * runH;

  const feeds = {};
  if (spec.single4ch) {
    // 4-channel MI-GAN style: [mask(-0.5..0.5), erased_r, erased_g, erased_b] in [-1, 1]
    const buf = new Float32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      const hole = inMask[i] > 0;
      const known = hole ? 0 : 1;
      buf[i] = known - 0.5;
      const o = i * 4;
      buf[pixels + i] = hole ? 0 : inRgba[o] / 127.5 - 1;
      buf[pixels * 2 + i] = hole ? 0 : inRgba[o + 1] / 127.5 - 1;
      buf[pixels * 3 + i] = hole ? 0 : inRgba[o + 2] / 127.5 - 1;
    }
    feeds[spec.imageName] = new ort.Tensor("float32", buf, [
      1,
      4,
      runH,
      runW,
    ]);
  } else if (spec.isUint8) {
    const imgBuf = new Uint8Array(pixels * 3);
    const maskBuf = new Uint8Array(pixels);
    for (let i = 0; i < pixels; i++) {
      const o = i * 4;
      imgBuf[i] = inRgba[o];
      imgBuf[pixels + i] = inRgba[o + 1];
      imgBuf[pixels * 2 + i] = inRgba[o + 2];
      const hole = inMask[i] > 0;
      maskBuf[i] = spec.invertMask ? (hole ? 0 : 255) : hole ? 255 : 0;
    }
    feeds[spec.imageName] = new ort.Tensor("uint8", imgBuf, [
      1,
      3,
      runH,
      runW,
    ]);
    if (spec.maskName) {
      feeds[spec.maskName] = new ort.Tensor("uint8", maskBuf, [
        1,
        1,
        runH,
        runW,
      ]);
    }
  } else {
    // Standard LaMa float32: image in [0, 1], mask in {0, 1} where 1 = hole
    const imgBuf = new Float32Array(pixels * 3);
    const maskBuf = new Float32Array(pixels);
    for (let i = 0; i < pixels; i++) {
      const o = i * 4;
      imgBuf[i] = inRgba[o] / 255;
      imgBuf[pixels + i] = inRgba[o + 1] / 255;
      imgBuf[pixels * 2 + i] = inRgba[o + 2] / 255;
      maskBuf[i] = inMask[i] > 0 ? 1 : 0;
    }
    feeds[spec.imageName] = new ort.Tensor("float32", imgBuf, [
      1,
      3,
      runH,
      runW,
    ]);
    if (spec.maskName) {
      feeds[spec.maskName] = new ort.Tensor("float32", maskBuf, [
        1,
        1,
        runH,
        runW,
      ]);
    }
  }

  let results = null;
  try {
    results = await session.run(feeds, [spec.outputName]);
    const outTensor = results[spec.outputName];
    const decodedPadded = decodeInpaintTensor(outTensor, runW, runH);
    const decoded =
      runW === targetW && runH === targetH
        ? decodedPadded
        : cropRgba(decodedPadded, runW, targetW, targetH);
    return resizeRGBA(decoded, targetW, targetH, width, height);
  } finally {
    for (const tensor of Object.values(feeds)) {
      tensor?.dispose?.();
    }
    results?.[spec.outputName]?.dispose?.();
  }
}

async function predict({ rgba, mask, width, height, modelKey, weights, fileName }) {
  const gpu = await gpuPromise;
  if (!gpuFailed && gpu) {
    try {
      const engine = await openSession(modelKey, weights, fileName, "webgpu");
      const out = await runInference(engine, rgba, mask, width, height);
      return { rgba: out, device: "webgpu" };
    } catch (e) {
      gpuFailed = true;
      console.warn("AI 修复 WebGPU 推理失败，自动回退 WASM CPU：", e);
    }
  }
  const engine = await openSession(modelKey, weights, fileName, "wasm");
  const out = await runInference(engine, rgba, mask, width, height);
  return { rgba: out, device: "wasm" };
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      if (data.type === "release") {
        await releaseSession();
        self.postMessage({ id: data.id, released: true });
        return;
      }
      const { rgba, device } = await predict(data);
      self.postMessage({ id: data.id, rgba, device }, [rgba.buffer]);
    } catch (e) {
      self.postMessage({
        id: data.id,
        error: e?.message || "ONNX 修复推理失败",
      });
    }
  });
};
