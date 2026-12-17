import { refineEdges } from "./edge.js";
import { alphaFrom, models, tensorData } from "./model-spec.js";
import * as ort from "onnxruntime-web/wasm";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm?url";
import weights from "./u2netp.onnx?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

const sessions = {};

async function predict(rgba, model, weightsFile) {
  const { size } = models[model];
  const session = (sessions[model] ??= await ort.InferenceSession.create(
    weightsFile
      ? new Uint8Array(await weightsFile.arrayBuffer())
      : new URL(weights, self.location.href).href,
    { executionProviders: ["wasm"] },
  ));
  const input = new ort.Tensor("float32", tensorData(rgba, size, model), [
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

// Serialize preview and batch requests on a single CPU session.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  const { id, rgba } = data;
  queue = queue.then(async () => {
    try {
      const alpha = data.matte
        ? refineEdges(data)
        : await predict(rgba, data.model, data.weights);
      self.postMessage({ id, alpha }, [alpha.buffer]);
    } catch (e) {
      self.postMessage({ id, error: e.message });
    }
  });
};
