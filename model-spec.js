// Downloads are pinned to one commit. Size and SHA-256 identify a local file
// regardless of its name, so a renamed copy from a mirror is still accepted.
const rmbg =
  "https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/";

export const models = {
  lite: { size: 320 },
  u2net: { size: 320 },
  rmbg: { size: 1024 },
};

export const variants = {
  u2net: {
    model: "u2net",
    label: "U²-Net",
    bytes: 175997641,
    sha256: "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491",
  },
  "rmbg-fp16": {
    model: "rmbg",
    label: "RMBG-1.4 fp16",
    url: rmbg + "model_fp16.onnx",
    bytes: 88217533,
    sha256: "9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d",
    gpu: true,
    f16: true,
  },
  "rmbg-fp32": {
    model: "rmbg",
    label: "RMBG-1.4 fp32",
    url: rmbg + "model.onnx",
    bytes: 176153355,
    sha256: "8cafcf770b06757c4eaced21b1a88e57fd2b66de01b8045f35f01535ba742e0f",
    gpu: true,
  },
  // Integer convolutions fall back to the CPU under WebGPU, so run it on WASM.
  "rmbg-int8": {
    model: "rmbg",
    label: "RMBG-1.4 int8",
    url: rmbg + "model_quantized.onnx",
    bytes: 44403226,
    sha256: "a6648479275dfd0ede0f3a8abc20aa5c437b394681b05e5af6d268250aaf40f3",
    gpu: false,
  },
};

export function normalizeModel(data) {
  if (Object.hasOwn(models, data?.model)) return data.model;
  return data?.full === true ? "u2net" : "lite";
}

export function identify(bytes, sha256) {
  return Object.keys(variants).find(
    (id) => variants[id].bytes === bytes && variants[id].sha256 === sha256,
  );
}

export function backend(id, gpu) {
  const v = variants[id];
  return gpu && v.gpu && (!v.f16 || gpu.f16) ? "webgpu" : "wasm";
}

function preference(gpu) {
  if (!gpu) return ["rmbg-int8", "rmbg-fp32", "rmbg-fp16"];
  return gpu.f16
    ? ["rmbg-fp16", "rmbg-fp32", "rmbg-int8"]
    : ["rmbg-fp32", "rmbg-int8", "rmbg-fp16"];
}

export const recommend = (gpu) => preference(gpu)[0];

export const pick = (available, gpu) =>
  preference(gpu).find((id) => available.includes(id));

let probe;
export function detectGPU() {
  return (probe ??= (async () => {
    try {
      const adapter = await globalThis.navigator?.gpu?.requestAdapter();
      return adapter ? { f16: adapter.features.has("shader-f16") } : null;
    } catch {
      return null;
    }
  })());
}

// U²-Net expects ImageNet statistics after scaling by the brightest channel.
// RMBG-1.4 expects x / 255 - 0.5 with unit deviation.
export function tensorData(rgba, size, model) {
  const pixels = size * size;
  const rgb = new Float32Array(pixels * 3);
  if (model === "rmbg") {
    for (let c = 0; c < 3; c++)
      for (let i = 0; i < pixels; i++)
        rgb[i + c * pixels] = rgba[i * 4 + c] / 255 - 0.5;
    return rgb;
  }
  let peak = 1;
  for (let i = 0; i < rgba.length; i += 4)
    peak = Math.max(peak, rgba[i], rgba[i + 1], rgba[i + 2]);
  for (let c = 0; c < 3; c++) {
    const mean = [0.485, 0.456, 0.406][c],
      sd = [0.229, 0.224, 0.225][c];
    for (let i = 0; i < pixels; i++)
      rgb[i + c * pixels] = (rgba[i * 4 + c] / peak - mean) / sd;
  }
  return rgb;
}

export function alphaFrom(mask) {
  let min = 1,
    max = 0;
  for (const x of mask) {
    min = Math.min(min, x);
    max = Math.max(max, x);
  }
  if (!(max - min > 0.001)) throw Error("未检测到明确的主体");
  const alpha = new Uint8ClampedArray(mask.length);
  for (let i = 0; i < mask.length; i++)
    alpha[i] = (255 * (mask[i] - min)) / (max - min);
  return alpha;
}
