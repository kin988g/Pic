import * as ort from "onnxruntime-web/webgpu";
import { decodeUpscaleTensor, rgbaToPaddedNCHW } from "./upscale-codec.js";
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

async function runTileWithEngine(engine, rgba, width, height, scale) {
  const { tensor, pw, ph } = rgbaToPaddedNCHW(rgba, width, height, 8);
  const inputName = engine.session.inputNames[0];
  const outputName = engine.session.outputNames[0];
  const input = new ort.Tensor("float32", tensor, [1, 3, ph, pw]);
  const outputs = await engine.session.run({ [inputName]: input }, [outputName]);
  const outTensor = outputs[outputName];
  try {
    return decodeUpscaleTensor(outTensor, rgba, width, height, pw, ph, scale);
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
            modelScale: res.modelScale,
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
