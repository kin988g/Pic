import { detectGPU } from "./model-spec.js";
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

function extractInputMeta(session) {
  const meta = {};
  const raw = session.inputMetadata;
  if (!raw) return meta;
  if (Array.isArray(raw)) {
    for (let i = 0; i < session.inputNames.length; i++) {
      if (raw[i]) meta[session.inputNames[i]] = raw[i];
    }
  } else if (typeof raw === "object") {
    Object.assign(meta, raw);
  }
  return meta;
}

function resolveModelSpec(session) {
  const names = session.inputNames || [];
  const meta = extractInputMeta(session);

  const maskName =
    names.find((n) => /mask/i.test(n)) || (names.length >= 2 ? names[1] : null);
  const imageName =
    names.find((n) => n !== maskName) || names[0] || "image";

  const imageInfo = meta[imageName] || {};
  const maskInfo = maskName ? meta[maskName] || {} : {};
  const imageType = String(imageInfo.type || "").toLowerCase();
  const maskType = String(maskInfo.type || "").toLowerCase();
  const imageShape = Array.isArray(imageInfo.shape) ? imageInfo.shape : [];

  const isUint8 = imageType === "uint8" || maskType === "uint8";
  const single4ch =
    !maskName &&
    imageShape.length === 4 &&
    (imageShape[1] === 4 || imageShape[3] === 4);

  let fixedHeight = null;
  let fixedWidth = null;
  if (imageShape.length === 4) {
    const h = Number(imageShape[2]);
    const w = Number(imageShape[3]);
    if (Number.isInteger(h) && h >= 64 && h <= 2048) fixedHeight = h;
    if (Number.isInteger(w) && w >= 64 && w <= 2048) fixedWidth = w;
  }

  return {
    imageName,
    maskName,
    outputName: session.outputNames[0],
    isUint8,
    single4ch,
    // Official MI-GAN uint8 ONNX pipelines expect mask=255 for known, 0 for hole.
    invertMask: isUint8,
    fixedHeight,
    fixedWidth,
  };
}

function resizeRGBA(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const dstIdx = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        out[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return out;
}

function resizeMask(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8Array(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.max(0, Math.floor(y * scaleY));
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.max(0, Math.floor(x * scaleX));
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((x + 1) * scaleX)));
      let hit = 0;
      for (let sy = sy0; sy < sy1 && !hit; sy++) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          if (src[row + sx]) {
            hit = 1;
            break;
          }
        }
      }
      out[y * dstW + x] = hit;
    }
  }
  return out;
}

function decodeOutputTensor(tensor, width, height) {
  const data = tensor.data;
  const dims = tensor.dims || [];
  const pixels = width * height;
  const out = new Uint8ClampedArray(pixels * 4);

  const isNHWC = dims.length === 4 && dims[3] === 3 && dims[1] !== 3;
  const isUint8 = data instanceof Uint8Array || data instanceof Uint8ClampedArray;

  let scale = 1;
  let bias = 0;
  if (!isUint8) {
    let min = Infinity;
    let max = -Infinity;
    const step = Math.max(1, Math.floor(data.length / 4096));
    for (let i = 0; i < data.length; i += step) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (max <= 1.5 && min >= -0.25) {
      scale = 255;
      bias = 0;
    } else if (max <= 1.5 && min < -0.25) {
      scale = 127.5;
      bias = 127.5;
    } else {
      scale = 1;
      bias = 0;
    }
  }

  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    if (isNHWC) {
      const s = i * 3;
      out[o] = Math.round(data[s] * scale + bias);
      out[o + 1] = Math.round(data[s + 1] * scale + bias);
      out[o + 2] = Math.round(data[s + 2] * scale + bias);
    } else {
      out[o] = Math.round(data[i] * scale + bias);
      out[o + 1] = Math.round(data[pixels + i] * scale + bias);
      out[o + 2] = Math.round(data[pixels * 2 + i] * scale + bias);
    }
    out[o + 3] = 255;
  }
  return out;
}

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
  const spec = resolveModelSpec(session);
  current = { key: modelKey, device, session, spec };
  return current;
}

async function runInference(engine, rgba, mask, width, height) {
  const { session, spec } = engine;
  const targetW = spec.fixedWidth || width;
  const targetH = spec.fixedHeight || height;
  const inRgba = resizeRGBA(rgba, width, height, targetW, targetH);
  const inMask = resizeMask(mask, width, height, targetW, targetH);
  const pixels = targetW * targetH;

  const feeds = {};
  if (spec.single4ch) {
    // 4-channel MI-GAN style: [mask(-0.5..0.5), erased_r, erased_g, erased_b] in [-1, 1]
    const buf = new Float32Array(pixels * 4);
    for (let i = 0; i < pixels; i++) {
      const hole = inMask[i] > 0;
      const known = hole ? 0 : 1;
      buf[i] = known - 0.5;
      const o = i * 4;
      buf[pixels + i] = hole ? 0 : (inRgba[o] / 127.5 - 1);
      buf[pixels * 2 + i] = hole ? 0 : (inRgba[o + 1] / 127.5 - 1);
      buf[pixels * 3 + i] = hole ? 0 : (inRgba[o + 2] / 127.5 - 1);
    }
    feeds[spec.imageName] = new ort.Tensor("float32", buf, [
      1,
      4,
      targetH,
      targetW,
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
      targetH,
      targetW,
    ]);
    if (spec.maskName) {
      feeds[spec.maskName] = new ort.Tensor("uint8", maskBuf, [
        1,
        1,
        targetH,
        targetW,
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
      targetH,
      targetW,
    ]);
    if (spec.maskName) {
      feeds[spec.maskName] = new ort.Tensor("float32", maskBuf, [
        1,
        1,
        targetH,
        targetW,
      ]);
    }
  }

  const results = await session.run(feeds, [spec.outputName]);
  const outTensor = results[spec.outputName];
  const decoded = decodeOutputTensor(outTensor, targetW, targetH);
  return resizeRGBA(decoded, targetW, targetH, width, height);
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
