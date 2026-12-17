import { refineEdges } from "./edge.js";
import * as ort from "onnxruntime-web/wasm";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url";
import weights from "./u2netp.onnx?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

const size = 320,
  pixels = size * size;
const models = {};

async function predict(rgba, weightsFile) {
  const key = weightsFile ? "full" : "lite";
  const model = (models[key] ??= await ort.InferenceSession.create(
    weightsFile
      ? new Uint8Array(await weightsFile.arrayBuffer())
      : new URL(weights, self.location.href).href,
    { executionProviders: ["wasm"] },
  ));
  const rgb = new Float32Array(pixels * 3);
  let peak = 1;
  for (let i = 0; i < rgba.length; i += 4)
    peak = Math.max(peak, rgba[i], rgba[i + 1], rgba[i + 2]);
  for (let channel = 0; channel < 3; channel++) {
    const mean = [0.485, 0.456, 0.406][channel],
      sd = [0.229, 0.224, 0.225][channel];
    for (let i = 0; i < pixels; i++)
      rgb[i + channel * pixels] = (rgba[i * 4 + channel] / peak - mean) / sd;
  }
  const input = new ort.Tensor("float32", rgb, [1, 3, size, size]);
  const [output] = model.outputNames;
  const result = await model.run({ [model.inputNames[0]]: input }, [output]);
  const mask = result[output].data;
  let min = 1,
    max = 0;
  for (const x of mask) {
    min = Math.min(min, x);
    max = Math.max(max, x);
  }
  if (!(max - min > 0.001)) throw Error("未检测到明确的主体");
  const alpha = new Uint8ClampedArray(pixels);
  for (let i = 0; i < pixels; i++)
    alpha[i] = (255 * (mask[i] - min)) / (max - min);
  return alpha;
}

// Serialize preview and batch requests on a single CPU session.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  const { id, rgba } = data;
  queue = queue.then(async () => {
    try {
      const alpha = data.matte
        ? refineEdges(data)
        : await predict(rgba, data.weightsFile);
      self.postMessage({ id, alpha }, [alpha.buffer]);
    } catch (e) {
      self.postMessage({ id, error: e.message });
    }
  });
};
