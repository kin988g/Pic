let worker;
let counter = 0;
const pending = new Map();
const caches = [false, true].map(() => ({
  masks: new WeakMap(),
  kits: new WeakMap(),
}));
let fullWeights;
export async function setFullModel(file) {
  const invalid = "请选择 rembg v0.0.0 原版 u2net.onnx，文件大小或校验值不匹配";
  if (file?.size !== 175997641) throw Error(invalid);
  if (!crypto.subtle) throw Error("请使用 HTTPS 或 localhost 校验模型");
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  if (
    hash !== "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491"
  )
    throw Error(invalid);
  fullWeights = new Blob([bytes]);
}

function submit(payload, transfers) {
  if (!worker) {
    worker = new Worker(new URL("./cutout.worker.js", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({ data: { id, error, alpha } }) => {
      const job = pending.get(id);
      pending.delete(id);
      if (error) job.reject(new Error(error));
      else job.resolve(alpha);
    };
    worker.onerror = () => {
      worker.terminate();
      worker = null;
      for (const job of pending.values())
        job.reject(new Error("无法加载抠图引擎"));
      pending.clear();
    };
  }
  return new Promise((resolve, reject) => {
    const id = counter++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload }, transfers);
  });
}

function predict(rgba, full) {
  return submit({ rgba, weightsFile: full ? fullWeights : undefined }, [
    rgba.buffer,
  ]);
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
      const alpha = await submit({ rgba, matte, width: w, height: h, rx, ry }, [
        rgba.buffer,
        matte.buffer,
      ]);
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
async function enrich(primary, rgba, size, full) {
  const gray = backdrop(rgba, size);
  if (gray === null) return primary;
  const extra = new Uint8ClampedArray(rgba.length);
  const weights = new Float32Array(primary.length);
  let pixels = 0;
  for (let i = 0; i < primary.length; i++) {
    const offset = i * 4;
    const distance = Math.max(
      Math.abs(rgba[offset] - gray),
      Math.abs(rgba[offset + 1] - gray),
      Math.abs(rgba[offset + 2] - gray),
    );
    const strength = Math.max(0, Math.min(1, (distance - 25) / 23));
    weights[i] = strength;
    if (strength > 0.75 && primary[i] < 64) pixels++;
    const mix = strength * Math.max(0, 1 - primary[i] / 80);
    for (let c = 0; c < 3; c++)
      extra[offset + c] = gray + (rgba[offset + c] - gray) * mix;
    extra[offset + 3] = 255;
  }
  if (pixels < primary.length * 0.002 || pixels > primary.length * 0.45)
    return primary;
  const residual = await predict(extra, full);
  const combined = primary.slice();
  for (let i = 0; i < primary.length; i++)
    combined[i] = Math.max(primary[i], weights[i] * residual[i]);
  return combined;
}
async function decode(file) {
  const img = new Image(),
    url = URL.createObjectURL(file);
  img.src = url;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  return img;
}
export async function cutout(
  file,
  multi = false,
  hd = false,
  decoded,
  full = false,
) {
  if (full && !fullWeights)
    throw Error("请先在批量处理设置中加载完整版 u2net.onnx");
  const { masks, kits } = caches[full ? 1 : 0];
  const img = decoded ?? (await decode(file));
  const size = 320,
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
        predict(multi ? rgba.slice() : rgba, full).catch((e) => {
          masks.delete(file);
          throw e;
        }),
      );
    if (multi && !kits.has(file)) {
      kits.set(
        file,
        masks
          .get(file)
          .then((primary) => enrich(primary, rgba, size, full))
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
  output.width = img.naturalWidth;
  output.height = img.naturalHeight;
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
