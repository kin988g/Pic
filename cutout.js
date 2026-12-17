import {
  detectGPU,
  identify,
  models,
  pick,
  recommend,
  variants,
} from "./model-spec.js";
import { decodePhoto } from "./decode.js";

const engines = {};
let counter = 0;
const memo = {};
function resetCache(model) {
  memo[model] = { masks: new WeakMap(), kits: new WeakMap() };
}
Object.keys(models).forEach(resetCache);

function spawn(kind) {
  return kind === "rmbg"
    ? new Worker(new URL("./rmbg.worker.js", import.meta.url), {
        type: "module",
      })
    : new Worker(new URL("./cutout.worker.js", import.meta.url), {
        type: "module",
      });
}
function submit(kind, payload, transfers) {
  if (!engines[kind]) {
    const engine = (engines[kind] = {
      worker: spawn(kind),
      pending: new Map(),
    });
    engine.worker.onmessage = ({ data }) => {
      const job = engine.pending.get(data.id);
      engine.pending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    engine.worker.onerror = () => {
      engine.worker.terminate();
      delete engines[kind];
      for (const job of engine.pending.values())
        job.reject(new Error("无法加载抠图引擎"));
    };
  }
  const { worker, pending } = engines[kind];
  return new Promise((resolve, reject) => {
    const id = counter++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload }, transfers);
  });
}

// Verified weights in memory. RMBG files also persist in Cache Storage, which
// is verified again on first use because site data can be altered on disk.
const weights = {};
const store = "pic-models-v1";
let stored = new Set();
let device = null;

async function sha256(buffer) {
  if (!crypto.subtle) throw Error("请使用 HTTPS 或 localhost 校验模型");
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
function openStore() {
  if (!globalThis.caches) throw Error("浏览器不支持本地模型缓存");
  return caches.open(store);
}
async function persist(id, blob) {
  try {
    await (await openStore()).put(variants[id].url, new Response(blob));
    stored.add(id);
  } catch {
    return "模型可用，但浏览器未能保存，刷新后需重新载入";
  }
}
function accept(id, blob) {
  weights[id] = blob;
  resetCache(variants[id].model);
}

export async function addWeights(file) {
  const invalid =
    "无法识别该模型。请选择 rembg v0.0.0 的 u2net.onnx，或 RMBG-1.4 onnx 目录下的 model_fp16.onnx、model.onnx、model_quantized.onnx";
  if (!Object.values(variants).some((v) => v.bytes === file?.size))
    throw Error(invalid);
  const bytes = await file.arrayBuffer();
  const id = identify(bytes.byteLength, await sha256(bytes));
  if (!id) throw Error(invalid);
  const blob = new Blob([bytes]);
  accept(id, blob);
  const warning = variants[id].url ? await persist(id, blob) : undefined;
  return { id, warning };
}

export async function downloadWeights(progress = () => {}) {
  const id = recommend(await detectGPU());
  const { url, bytes, sha256: expected } = variants[id];
  const response = await fetch(url);
  if (!response.ok) throw Error("下载失败（HTTP " + response.status + "）");
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    progress(received, bytes);
  }
  const blob = new Blob(chunks);
  if (
    blob.size !== bytes ||
    (await sha256(await blob.arrayBuffer())) !== expected
  )
    throw Error("下载的文件不完整或校验值不匹配，请重试");
  accept(id, blob);
  return { id, warning: await persist(id, blob) };
}

export async function storedWeights() {
  try {
    const cache = await openStore();
    const found = new Set();
    for (const [id, v] of Object.entries(variants))
      if (v.url && (await cache.match(v.url))) found.add(id);
    stored = found;
  } catch {
    stored = new Set();
  }
  return [...stored];
}

export async function clearWeights() {
  if (globalThis.caches) await caches.delete(store);
  stored = new Set();
  for (const id of Object.keys(weights))
    if (variants[id].model === "rmbg") delete weights[id];
  resetCache("rmbg");
  engines.rmbg?.worker.terminate();
  delete engines.rmbg;
  device = null;
}

export function modelReady(model) {
  if (model === "lite") return true;
  return Object.keys(weights)
    .concat([...stored])
    .some((id) => variants[id].model === model);
}

export const lastDevice = () => device;

async function resolveWeights(model) {
  if (model === "u2net") {
    if (!weights.u2net)
      throw Error("请先在「本地抠图模型」中载入完整版 u2net.onnx");
    return "u2net";
  }
  const gpu = await detectGPU();
  const available = () => [...new Set([...Object.keys(weights), ...stored])];
  let id = pick(available(), gpu);
  if (!id) {
    await storedWeights();
    id = pick(available(), gpu);
  }
  if (!id) throw Error("请先在「本地抠图模型」中下载或载入 RMBG-1.4");
  if (!weights[id]) {
    const cache = await openStore();
    const blob = await (await cache.match(variants[id].url))?.blob();
    if (
      !blob ||
      blob.size !== variants[id].bytes ||
      (await sha256(await blob.arrayBuffer())) !== variants[id].sha256
    ) {
      await cache.delete(variants[id].url);
      stored.delete(id);
      throw Error("已保存的模型文件损坏，请重新下载");
    }
    weights[id] = blob;
  }
  return id;
}

async function predict(rgba, model) {
  if (model === "lite")
    return (await submit("u2net", { rgba, model }, [rgba.buffer])).alpha;
  const variant = await resolveWeights(model);
  const kind = model === "rmbg" ? "rmbg" : "u2net";
  const reply = await submit(
    kind,
    { rgba, model, variant, weights: weights[variant] },
    [rgba.buffer],
  );
  if (reply.device) device = reply.device;
  return reply.alpha;
}

// Process tiles with overlapping read margins, keeping the source image
// immutable and limiting scratch memory even for 48 MP camera files.
async function compositeHD(img, mask, output) {
  const { width, height } = output;
  const rx = Math.max(1, Math.round((2 * width) / mask.width));
  const ry = Math.max(1, Math.round((2 * height) / mask.height));
  const tile = document.createElement("canvas");
  const step = 1024;
  tile.width = Math.min(width, step + 2 * rx);
  tile.height = Math.min(height, step + 2 * ry);
  const t = tile.getContext("2d", { willReadFrequently: true });
  const g = output.getContext("2d");
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const left = Math.max(0, x - rx),
        top = Math.max(0, y - ry);
      const w = Math.min(width, x + step + rx) - left,
        h = Math.min(height, y + step + ry) - top;
      t.clearRect(0, 0, w, h);
      t.drawImage(img, left, top, w, h, 0, 0, w, h);
      const source = t.getImageData(0, 0, w, h);
      t.clearRect(0, 0, w, h);
      t.imageSmoothingQuality = "high";
      t.drawImage(mask, -left, -top, width, height);
      const matte = t.getImageData(0, 0, w, h).data;
      const rgba = source.data;
      const { alpha } = await submit(
        "u2net",
        { rgba, matte, width: w, height: h, rx, ry },
        [rgba.buffer, matte.buffer],
      );
      t.putImageData(new ImageData(alpha, w, h), 0, 0);
      t.globalCompositeOperation = "source-in";
      t.drawImage(img, left, top, w, h, 0, 0, w, h);
      t.globalCompositeOperation = "source-over";
      const cw = Math.min(step, width - x),
        ch = Math.min(step, height - y);
      g.drawImage(tile, x - left, y - top, cw, ch, x, y, cw, ch);
    }
  }
  tile.width = 0;
}

// Only augment saliency when the border gives consistent evidence of a
// light, neutral studio background. Busy scenes retain the single mask.
function backdrop(rgba, size) {
  const samples = [];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      if (x > 2 && y > 2 && x < size - 3 && y < size - 3) continue;
      const offset = (y * size + x) * 4;
      const r = rgba[offset],
        g = rgba[offset + 1],
        b = rgba[offset + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) <= 24)
        samples.push((r + g + b) / 3);
    }
  const count = size * size - (size - 6) ** 2;
  if (samples.length < count * 0.85) return null;
  samples.sort((a, b) => a - b);
  if (samples[Math.floor(samples.length * 0.1)] < 175) return null;
  const median = samples[Math.floor(samples.length * 0.5)];
  return samples.filter((t) => Math.abs(t - median) <= 36).length >= count * 0.8
    ? median
    : null;
}
async function enrich(primary, rgba, size, model) {
  const gray = backdrop(rgba, size);
  if (gray === null) return primary;
  const extra = new Uint8ClampedArray(rgba.length);
  const gain = new Float32Array(primary.length);
  let pixels = 0;
  for (let i = 0; i < primary.length; i++) {
    const offset = i * 4;
    const distance = Math.max(
      Math.abs(rgba[offset] - gray),
      Math.abs(rgba[offset + 1] - gray),
      Math.abs(rgba[offset + 2] - gray),
    );
    const strength = Math.max(0, Math.min(1, (distance - 25) / 23));
    gain[i] = strength;
    if (strength > 0.75 && primary[i] < 64) pixels++;
    const mix = strength * Math.max(0, 1 - primary[i] / 80);
    for (let c = 0; c < 3; c++)
      extra[offset + c] = gray + (rgba[offset + c] - gray) * mix;
    extra[offset + 3] = 255;
  }
  if (pixels < primary.length * 0.002 || pixels > primary.length * 0.45)
    return primary;
  const residual = await predict(extra, model);
  const combined = primary.slice();
  for (let i = 0; i < primary.length; i++)
    combined[i] = Math.max(primary[i], gain[i] * residual[i]);
  return combined;
}
export async function cutout(
  file,
  multi = false,
  hd = false,
  decoded,
  model = "lite",
) {
  if (!Object.hasOwn(models, model)) throw Error("未知的抠图模型");
  const { masks, kits } = memo[model];
  const img = decoded ?? (await decodePhoto(file));
  const { size } = models[model],
    mask = document.createElement("canvas");
  mask.width = mask.height = size;
  const ctx = mask.getContext("2d");
  if (!masks.has(file) || (multi && !kits.has(file))) {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    const rgba = ctx.getImageData(0, 0, size, size).data;
    if (!masks.has(file))
      masks.set(
        file,
        predict(multi ? rgba.slice() : rgba, model).catch((e) => {
          masks.delete(file);
          throw e;
        }),
      );
    if (multi && !kits.has(file)) {
      kits.set(
        file,
        masks
          .get(file)
          .then((primary) => enrich(primary, rgba, size, model))
          .catch((e) => {
            kits.delete(file);
            throw e;
          }),
      );
    }
  }
  const alpha = await (multi ? kits : masks).get(file);
  const matte = ctx.createImageData(size, size);
  for (let i = 0; i < alpha.length; i++) matte.data[4 * i + 3] = alpha[i];
  ctx.putImageData(matte, 0, 0);
  const output = document.createElement("canvas");
  output.width = img.naturalWidth || img.width;
  output.height = img.naturalHeight || img.height;
  const g = output.getContext("2d");
  if (hd) {
    await compositeHD(img, mask, output);
    return output;
  }
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = "destination-in";
  g.imageSmoothingQuality = "high";
  g.drawImage(mask, 0, 0, output.width, output.height);
  g.globalCompositeOperation = "source-over";
  return output;
}
