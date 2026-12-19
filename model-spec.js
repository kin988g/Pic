import { toMask, toPlanarRGB } from "./mask-model.js";

// Downloads are pinned to one commit. Size and SHA-256 identify a local file
// regardless of its name, so a renamed copy from a mirror is still accepted.
const rmbg =
  "https://huggingface.co/briaai/RMBG-1.4/resolve/da1d078376e6691105a5530a374a010627fc60b5/onnx/";

export const LOCAL_MODEL_MIN_BYTES = 5 * 1024 * 1024;
export const LOCAL_MODEL_MAX_BYTES = 600 * 1024 * 1024;

export const models = {
  lite: {
    size: 320,
    license: "Apache-2.0",
    commercial: true,
    label: "U²-NetP 轻量（内置）",
    norm: "imagenet",
  },
  u2net: {
    size: 320,
    license: "Apache-2.0",
    commercial: true,
    label: "U²-Net 完整（可商用）",
    norm: "imagenet",
  },
  isnet: {
    size: 1024,
    license: "Apache-2.0",
    commercial: true,
    label: "IS-Net 通用高精度（可商用）",
    norm: "centered",
  },
  birefnet: {
    size: 1024,
    license: "MIT",
    commercial: true,
    label: "BiRefNet-lite 高精度（可商用）",
    norm: "imagenet",
  },
  "birefnet-hr": {
    size: 2048,
    license: "MIT",
    commercial: true,
    label: "BiRefNet-HR 2K 旗舰（可商用）",
    norm: "imagenet",
  },
  ben2: {
    size: 1024,
    license: "MIT",
    commercial: true,
    label: "BEN2 复杂边缘高精度（可商用）",
    norm: "imagenet",
  },
  rmbg: {
    size: 1024,
    license: "bria-rmbg-1.4",
    commercial: false,
    label: "RMBG-1.4 高精度（仅限非商用）",
    norm: "centered",
  },
};

export const variants = {
  u2net: {
    model: "u2net",
    label: "U²-Net",
    bytes: 175997641,
    sha256: "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491",
    license: "Apache-2.0",
    commercial: true,
  },
  "isnet-local": {
    model: "isnet",
    label: "IS-Net 通用高精度（本地）",
    cacheKey: "https://pic-local.invalid/models/isnet-local.onnx",
    gpu: true,
    local: true,
    license: "Apache-2.0",
    commercial: true,
  },
  "birefnet-local": {
    model: "birefnet",
    label: "BiRefNet-lite 高精度（本地）",
    cacheKey: "https://pic-local.invalid/models/birefnet-local.onnx",
    gpu: true,
    local: true,
    license: "MIT",
    commercial: true,
  },
  "birefnet-hr-local": {
    model: "birefnet-hr",
    label: "BiRefNet-HR 2K 旗舰（本地）",
    cacheKey: "https://pic-local.invalid/models/birefnet-hr-local.onnx",
    gpu: true,
    f16: true,
    local: true,
    license: "MIT",
    commercial: true,
  },
  "ben2-local": {
    model: "ben2",
    label: "BEN2 复杂边缘高精度（本地）",
    cacheKey: "https://pic-local.invalid/models/ben2-local.onnx",
    gpu: true,
    local: true,
    license: "MIT",
    commercial: true,
  },
  "rmbg-fp16": {
    model: "rmbg",
    label: "RMBG-1.4 fp16",
    url: rmbg + "model_fp16.onnx",
    bytes: 88217533,
    sha256: "9fdfdb41866d872e0acf4a010c35c1a8547bf0eebe0d1544406bbf1c824cb59d",
    gpu: true,
    f16: true,
    license: "bria-rmbg-1.4",
    commercial: false,
  },
  "rmbg-fp32": {
    model: "rmbg",
    label: "RMBG-1.4 fp32",
    url: rmbg + "model.onnx",
    bytes: 176153355,
    sha256: "8cafcf770b06757c4eaced21b1a88e57fd2b66de01b8045f35f01535ba742e0f",
    gpu: true,
    license: "bria-rmbg-1.4",
    commercial: false,
  },
  // Integer convolutions fall back to the CPU under WebGPU, so run it on WASM.
  "rmbg-int8": {
    model: "rmbg",
    label: "RMBG-1.4 int8",
    url: rmbg + "model_quantized.onnx",
    bytes: 44403226,
    sha256: "a6648479275dfd0ede0f3a8abc20aa5c437b394681b05e5af6d268250aaf40f3",
    gpu: false,
    license: "bria-rmbg-1.4",
    commercial: false,
  },
};

export function storageKey(id) {
  const v = variants[id];
  return v?.cacheKey || v?.url || null;
}

export function normalizeModel(data) {
  if (Object.hasOwn(models, data?.model)) return data.model;
  return data?.full === true ? "u2net" : "lite";
}

export function identify(bytes, sha256) {
  return Object.keys(variants).find(
    (id) =>
      typeof variants[id].bytes === "number" &&
      typeof variants[id].sha256 === "string" &&
      variants[id].bytes === bytes &&
      variants[id].sha256 === sha256,
  );
}

// Identify either an exact verified official weight (via bytes + SHA-256) or a
// user-supplied local commercial ONNX file (IS-Net / BiRefNet / BEN2) within a
// safe file size range. Rejects non-.onnx files and implausible sizes.
export function classifyLocalModel(fileName, bytes, sha256) {
  if (typeof bytes === "number" && typeof sha256 === "string") {
    const exact = identify(bytes, sha256);
    if (exact) return exact;
  }
  if (typeof fileName !== "string") return undefined;
  const base = fileName.trim().split(/[\\/]/).pop() || "";
  if (!/\.onnx$/i.test(base)) return undefined;
  if (
    !Number.isFinite(bytes) ||
    bytes < LOCAL_MODEL_MIN_BYTES ||
    bytes > LOCAL_MODEL_MAX_BYTES
  )
    return undefined;
  if (/ben[-_]?2/i.test(base)) return "ben2-local";
  if (/birefnet[-_]?hr/i.test(base)) return "birefnet-hr-local";
  if (/birefnet/i.test(base)) return "birefnet-local";
  if (/is[-_]?net/i.test(base)) return "isnet-local";
  return undefined;
}

const ONNX_VARINT_FIELDS = new Set([1, 5]);
const ONNX_DELIMITED_FIELDS = new Set([2, 3, 4, 6, 7, 8, 14, 20, 25]);

// Lightweight protobuf header check for ONNX ModelProto to reject corrupted
// or renamed non-ONNX files (HTML, JSON, ZIP, images, zeroed buffers).
export function isValidOnnxHeader(header) {
  if (!(header instanceof Uint8Array) || header.length < 8) return false;
  let nonZero = false;
  for (let i = 0; i < Math.min(header.length, 64); i++) {
    if (header[i] !== 0) {
      nonZero = true;
      break;
    }
  }
  if (!nonZero) return false;
  // Reject obvious text / archive / image signatures.
  const b0 = header[0],
    b1 = header[1],
    b2 = header[2],
    b3 = header[3];
  if (b0 === 0x3c || b0 === 0x7b || b0 === 0x5b) return false; // < { [
  if (b0 === 0x50 && b1 === 0x4b) return false; // PK (zip)
  if (b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46) return false; // %PDF
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return false; // PNG
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return false; // JPEG

  // Decode first protobuf field tag varint.
  let tag = 0;
  let shift = 0;
  for (let i = 0; i < Math.min(5, header.length); i++) {
    const byte = header[i];
    tag |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      const wireType = tag & 0x07;
      const field = tag >>> 3;
      if (wireType === 0 && ONNX_VARINT_FIELDS.has(field)) return true;
      if (wireType === 2 && ONNX_DELIMITED_FIELDS.has(field)) return true;
      return false;
    }
    shift += 7;
  }
  return false;
}

export function backend(id, gpu) {
  const v = variants[id];
  return gpu && v?.gpu && (!v.f16 || gpu.f16) ? "webgpu" : "wasm";
}

function preference(gpu) {
  if (!gpu) return ["rmbg-int8", "rmbg-fp32", "rmbg-fp16"];
  return gpu.f16
    ? ["rmbg-fp16", "rmbg-fp32", "rmbg-int8"]
    : ["rmbg-fp32", "rmbg-int8", "rmbg-fp16"];
}

export const recommend = (gpu) => preference(gpu)[0];

export const pick = (available, gpu, model = "rmbg") => {
  if (model === "rmbg")
    return preference(gpu).find((id) => available.includes(id));
  if (model === "isnet")
    return available.includes("isnet-local") ? "isnet-local" : undefined;
  if (model === "birefnet")
    return available.includes("birefnet-local") ? "birefnet-local" : undefined;
  if (model === "ben2")
    return available.includes("ben2-local") ? "ben2-local" : undefined;
  return available.find((id) => variants[id]?.model === model);
};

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
// RMBG-1.4 and IS-Net expect x / 255 - 0.5 with unit deviation.
// BiRefNet and BEN2 expect standard ImageNet normalization (x / 255 - mean) / std.
export function tensorData(rgba, size, model) {
  if (model === "rmbg" || model === "isnet")
    return toPlanarRGB(rgba, size, "centered");
  if (model === "birefnet" || model === "ben2")
    return toPlanarRGB(rgba, size, "imagenet");
  return toPlanarRGB(rgba, size, "imagenet-peak");
}

export function alphaFrom(mask, opts) {
  return toMask(mask, undefined, opts);
}
