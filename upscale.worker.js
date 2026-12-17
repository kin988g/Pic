import * as ort from "onnxruntime-web/webgpu";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

let gpuProbe = null;
function hasWebGPU() {
  return (gpuProbe ??= (async () => {
    try {
      const adapter = await globalThis.navigator?.gpu?.requestAdapter();
      return Boolean(adapter);
    } catch {
      return false;
    }
  })());
}

let current = null; // { modelId, device, session }
let gpuFailed = false;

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

async function openSession(modelId, weights, device) {
  if (current?.modelId === modelId && current.device === device) return current;
  await releaseSession();
  const bytes =
    weights instanceof Uint8Array
      ? weights
      : new Uint8Array(await weights.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [device],
  });
  current = { modelId, device, session };
  return current;
}

// Pad tile dimensions to a multiple of 8 using edge replication so both
// convolutional (Real-ESRGAN / ESPCN) and window-attention (Swin2SR) models
// accept arbitrary edge tiles without shape-divisibility errors.
function rgbaToPaddedNCHW(rgba, width, height, align = 8) {
  const padW = (align - (width % align)) % align;
  const padH = (align - (height % align)) % align;
  const pw = width + padW;
  const ph = height + padH;
  const plane = pw * ph;
  const tensor = new Float32Array(3 * plane);
  const gOff = plane;
  const bOff = plane * 2;
  for (let y = 0; y < ph; y++) {
    const sy = y < height ? y : height - 1;
    const srcRow = sy * width;
    const dstRow = y * pw;
    for (let x = 0; x < pw; x++) {
      const sx = x < width ? x : width - 1;
      const si = (srcRow + sx) * 4;
      const di = dstRow + x;
      tensor[di] = rgba[si] / 255;
      tensor[gOff + di] = rgba[si + 1] / 255;
      tensor[bOff + di] = rgba[si + 2] / 255;
    }
  }
  return { tensor, pw, ph };
}

function upscaleAlpha2x(srcRgba, srcW, srcH, outRgba, outW, outH) {
  let opaque = true;
  for (let i = 3; i < srcRgba.length; i += 4) {
    if (srcRgba[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) {
    for (let i = 3; i < outRgba.length; i += 4) outRgba[i] = 255;
    return;
  }
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  for (let oy = 0; oy < outH; oy++) {
    const sy = (oy + 0.5) * 0.5 - 0.5;
    const y0 = Math.max(0, Math.min(maxY, Math.floor(sy)));
    const y1 = Math.min(maxY, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const outRow = oy * outW;
    for (let ox = 0; ox < outW; ox++) {
      const sx = (ox + 0.5) * 0.5 - 0.5;
      const x0 = Math.max(0, Math.min(maxX, Math.floor(sx)));
      const x1 = Math.min(maxX, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const a00 = srcRgba[(row0 + x0) * 4 + 3];
      const a10 = srcRgba[(row0 + x1) * 4 + 3];
      const a01 = srcRgba[(row1 + x0) * 4 + 3];
      const a11 = srcRgba[(row1 + x1) * 4 + 3];
      const top = a00 + (a10 - a00) * fx;
      const bot = a01 + (a11 - a01) * fx;
      outRgba[(outRow + ox) * 4 + 3] = Math.round(top + (bot - top) * fy);
    }
  }
}

function nchwToRgba(outputTensor, srcRgba, srcW, srcH, pw, ph, scale) {
  const dims = outputTensor.dims;
  const data = outputTensor.data;
  if (!dims || dims.length !== 4 || dims[0] !== 1 || dims[1] !== 3) {
    throw new Error(
      `不支持的超分模型输出维度 [${dims ? dims.join(",") : "unknown"}]，需要 [1,3,2H,2W]`,
    );
  }
  const outPH = dims[2];
  const outPW = dims[3];
  const expectedH = ph * scale;
  const expectedW = pw * scale;
  if (outPH !== expectedH || outPW !== expectedW) {
    throw new Error(
      `模型输出倍率不匹配：期望 ${expectedW}×${expectedH}，实际 ${outPW}×${outPH}`,
    );
  }

  // Detect whether model outputs normalized [0, 1] or [0, 255].
  let maxSample = 0;
  const step = Math.max(1, Math.floor(data.length / 4096));
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (v > maxSample) maxSample = v;
  }
  const mul = maxSample > 2.5 ? 1 : 255;

  const outW = srcW * scale;
  const outH = srcH * scale;
  const plane = outPW * outPH;
  const gOff = plane;
  const bOff = plane * 2;
  const outRgba = new Uint8ClampedArray(outW * outH * 4);

  for (let y = 0; y < outH; y++) {
    const srcRow = y * outPW;
    const dstRow = y * outW;
    for (let x = 0; x < outW; x++) {
      const si = srcRow + x;
      const di = (dstRow + x) * 4;
      outRgba[di] = Math.max(0, Math.min(255, Math.round(data[si] * mul)));
      outRgba[di + 1] = Math.max(
        0,
        Math.min(255, Math.round(data[gOff + si] * mul)),
      );
      outRgba[di + 2] = Math.max(
        0,
        Math.min(255, Math.round(data[bOff + si] * mul)),
      );
    }
  }
  upscaleAlpha2x(srcRgba, srcW, srcH, outRgba, outW, outH);
  return { rgba: outRgba, width: outW, height: outH };
}

async function runTileWithEngine(engine, rgba, width, height, scale) {
  const { tensor, pw, ph } = rgbaToPaddedNCHW(rgba, width, height, 8);
  const inputName = engine.session.inputNames[0];
  const outputName = engine.session.outputNames[0];
  const input = new ort.Tensor("float32", tensor, [1, 3, ph, pw]);
  const outputs = await engine.session.run({ [inputName]: input }, [outputName]);
  const outTensor = outputs[outputName];
  try {
    return nchwToRgba(outTensor, rgba, width, height, pw, ph, scale);
  } finally {
    if (typeof input.dispose === "function") input.dispose();
    if (typeof outTensor?.dispose === "function") outTensor.dispose();
  }
}

async function inferTile({ rgba, width, height, scale = 2, modelId, weights }) {
  if (!gpuFailed && (await hasWebGPU())) {
    try {
      const engine = await openSession(modelId, weights, "webgpu");
      const out = await runTileWithEngine(engine, rgba, width, height, scale);
      return { ...out, device: "webgpu" };
    } catch (err) {
      gpuFailed = true;
      console.warn("WebGPU 超分推理失败，自动回退到 WASM", err);
    }
  }
  const engine = await openSession(modelId, weights, "wasm");
  const out = await runTileWithEngine(engine, rgba, width, height, scale);
  return { ...out, device: "wasm" };
}

async function initModel({ modelId, weights }) {
  if (!gpuFailed && (await hasWebGPU())) {
    try {
      await openSession(modelId, weights, "webgpu");
      return { device: "webgpu" };
    } catch (err) {
      gpuFailed = true;
      console.warn("WebGPU 初始化超分模型失败，改用 WASM", err);
    }
  }
  await openSession(modelId, weights, "wasm");
  return { device: "wasm" };
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    const { id, type } = data;
    try {
      if (type === "release") {
        await releaseSession();
        self.postMessage({ id, ok: true });
        return;
      }
      if (type === "init") {
        const res = await initModel(data);
        self.postMessage({ id, ok: true, device: res.device });
        return;
      }
      if (type === "tile") {
        const res = await inferTile(data);
        self.postMessage(
          {
            id,
            rgba: res.rgba,
            width: res.width,
            height: res.height,
            device: res.device,
          },
          [res.rgba.buffer],
        );
        return;
      }
      throw new Error("未知的超分任务类型: " + type);
    } catch (err) {
      self.postMessage({ id, error: err?.message || String(err) });
    }
  });
};
