import { detectGPU } from "./model-spec.js";
import { extractDbNetBoxes, prepareDbNetInput } from "./dbnet-codec.js";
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
let current = null; // { modelKey, device, session }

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

async function openSession(modelKey, weights, device) {
  if (current?.modelKey === modelKey && current.device === device) return current;
  await releaseSession();
  const bytes =
    weights instanceof Uint8Array
      ? weights
      : new Uint8Array(await weights.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [device],
  });
  current = { modelKey, device, session };
  return current;
}

async function runDetect(engine, rgba, width, height, maxSide = 960) {
  const { session } = engine;
  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const { tensor, width: inW, height: inH } = prepareDbNetInput(
    rgba,
    width,
    height,
    maxSide,
  );
  const input = new ort.Tensor("float32", tensor, [1, 3, inH, inW]);
  let outputs = null;
  try {
    outputs = await session.run({ [inputName]: input }, [outputName]);
    const outTensor = outputs[outputName];
    const dims = outTensor?.dims || [];
    const mapH =
      dims.length === 4 && Number.isInteger(dims[2]) && dims[2] > 0
        ? dims[2]
        : inH;
    const mapW =
      dims.length === 4 && Number.isInteger(dims[3]) && dims[3] > 0
        ? dims[3]
        : inW;
    return extractDbNetBoxes(outTensor.data, mapW, mapH);
  } finally {
    input.dispose?.();
    outputs?.[outputName]?.dispose?.();
  }
}

async function initModel({ modelKey, weights }) {
  const gpu = await gpuPromise;
  if (!gpuFailed && gpu) {
    try {
      await openSession(modelKey, weights, "webgpu");
      return { device: "webgpu" };
    } catch (e) {
      gpuFailed = true;
      console.warn("DBNet 文字检测 WebGPU 初始化失败，回退 WASM：", e);
    }
  }
  await openSession(modelKey, weights, "wasm");
  return { device: "wasm" };
}

async function detect({ rgba, width, height, modelKey, weights, maxSide }) {
  const gpu = await gpuPromise;
  if (!gpuFailed && gpu) {
    try {
      const engine = await openSession(modelKey, weights, "webgpu");
      const boxes = await runDetect(engine, rgba, width, height, maxSide);
      return { boxes, device: "webgpu" };
    } catch (e) {
      gpuFailed = true;
      console.warn("DBNet 文字检测 WebGPU 推理失败，回退 WASM：", e);
    }
  }
  const engine = await openSession(modelKey, weights, "wasm");
  const boxes = await runDetect(engine, rgba, width, height, maxSide);
  return { boxes, device: "wasm" };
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
      if (data.type === "init") {
        const res = await initModel(data);
        self.postMessage({ id: data.id, ok: true, device: res.device });
        return;
      }
      if (data.type === "detect") {
        const res = await detect(data);
        self.postMessage({ id: data.id, boxes: res.boxes, device: res.device });
        return;
      }
      throw new Error("未知的文字检测任务类型：" + data.type);
    } catch (e) {
      self.postMessage({
        id: data.id,
        error: e?.message || "DBNet 文字检测推理失败",
      });
    }
  });
};
