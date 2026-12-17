import { alphaFrom, backend, detectGPU, tensorData } from "./model-spec.js";
import * as ort from "onnxruntime-web/webgpu";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

const size = 1024;
const gpu = detectGPU();
// Hold one variant at a time; the fp32 weights alone take 168 MiB.
let current = null;

async function open(variant, weights, device) {
  if (current?.variant === variant && current.device === device) return current;
  await current?.session.release();
  current = null;
  const bytes = new Uint8Array(await weights.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [device],
  });
  return (current = { variant, device, session });
}

async function run({ session }, rgba) {
  const input = new ort.Tensor("float32", tensorData(rgba, size, "rmbg"), [
    1,
    3,
    size,
    size,
  ]);
  const [output] = session.outputNames;
  const result = await session.run({ [session.inputNames[0]]: input }, [
    output,
  ]);
  return alphaFrom(result[output].data);
}

let gpuFailed = false;
async function predict({ rgba, variant, weights }) {
  if (!gpuFailed && backend(variant, await gpu) === "webgpu") {
    try {
      const engine = await open(variant, weights, "webgpu");
      return { alpha: await run(engine, rgba), device: "webgpu" };
    } catch (e) {
      gpuFailed = true;
      console.warn("WebGPU 推理失败，改用 CPU", e);
    }
  }
  const engine = await open(variant, weights, "wasm");
  return { alpha: await run(engine, rgba), device: "wasm" };
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      const { alpha, device } = await predict(data);
      self.postMessage({ id: data.id, alpha, device }, [alpha.buffer]);
    } catch (e) {
      self.postMessage({ id: data.id, error: e.message });
    }
  });
};
