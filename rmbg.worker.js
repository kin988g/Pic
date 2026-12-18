import {
  resizeAlphaMap,
  resizeSquareRGBA,
  resolveMattingIO,
  toMask,
  toPlanarRGB,
} from "./mask-model.js";
import { backend, detectGPU, models } from "./model-spec.js";
import * as ort from "onnxruntime-web/webgpu";
import runtime from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url";
import wasm from "./node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: new URL(runtime, self.location.href).href,
  wasm: new URL(wasm, self.location.href).href,
};

const gpu = detectGPU();
// Hold one heavy 1024px session at a time to protect GPU/RAM budgets.
let current = null;

async function releaseCurrent() {
  if (!current) return;
  const session = current.session;
  current = null;
  await session.release();
}

async function open(variant, weights, device) {
  if (
    current?.variant === variant &&
    current.device === device &&
    current.weights === weights
  )
    return current;
  await releaseCurrent();
  const bytes = new Uint8Array(await weights.arrayBuffer());
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: [device],
  });
  return (current = { variant, weights, device, session });
}

async function run({ session }, rgba, { size, norm, applySigmoid }) {
  const { inputName, outputName, inferWidth, inferHeight } = resolveMattingIO(
    session,
    size,
  );
  const workRgba =
    inferWidth === size && inferHeight === size
      ? rgba
      : resizeSquareRGBA(rgba, size, size, inferWidth, inferHeight);
  const input = new ort.Tensor(
    "float32",
    toPlanarRGB(workRgba, inferWidth, norm, inferHeight),
    [1, 3, inferHeight, inferWidth],
  );
  let result = null;
  try {
    result = await session.run({ [inputName]: input }, [outputName]);
    const outTensor = result[outputName];
    const dims = outTensor?.dims || [];
    const outH =
      dims.length === 4 && Number.isInteger(dims[2]) && dims[2] > 0
        ? dims[2]
        : inferHeight;
    const outW =
      dims.length === 4 && Number.isInteger(dims[3]) && dims[3] > 0
        ? dims[3]
        : inferWidth;
    const rawAlpha = toMask(outTensor.data, undefined, { applySigmoid });
    const expectedLen = outW * outH;
    const sizedAlpha =
      rawAlpha.length >= expectedLen
        ? rawAlpha.subarray(0, expectedLen)
        : rawAlpha;
    return outW === size && outH === size
      ? new Uint8ClampedArray(sizedAlpha)
      : resizeAlphaMap(sizedAlpha, outW, outH, size, size);
  } finally {
    input.dispose?.();
    result?.[outputName]?.dispose?.();
  }
}

const gpuFailed = new Set();

async function predict({
  rgba,
  model = "rmbg",
  variant,
  weights,
  size,
  norm,
  applySigmoid = "auto",
}) {
  const spec = models[model] || models.rmbg;
  const opts = {
    size: Number.isInteger(size) && size > 0 ? size : spec.size,
    norm: norm || spec.norm || "centered",
    applySigmoid,
  };
  if (!gpuFailed.has(variant) && backend(variant, await gpu) === "webgpu") {
    try {
      const engine = await open(variant, weights, "webgpu");
      return { alpha: await run(engine, rgba, opts), device: "webgpu" };
    } catch (e) {
      gpuFailed.add(variant);
      console.warn("WebGPU 推理失败，改用 CPU", e);
    }
  }
  const engine = await open(variant, weights, "wasm");
  return { alpha: await run(engine, rgba, opts), device: "wasm" };
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      if (data.type === "release") {
        await releaseCurrent();
        self.postMessage({ id: data.id, released: true });
        return;
      }
      const { alpha, device } = await predict(data);
      self.postMessage({ id: data.id, alpha, device }, [alpha.buffer]);
    } catch (e) {
      const message =
        e instanceof Error && e.message
          ? e.message
          : typeof e === "number"
            ? "ONNX WASM 推理异常（FP16 权重需要支持 shader-f16 的 WebGPU；纯 CPU 环境请改用 IS-Net / FP32 权重）"
            : String(e || "抠图推理失败");
      self.postMessage({ id: data.id, error: message });
    }
  });
};
