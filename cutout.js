let worker;
let counter = 0;
const pending = new Map();
const masks = new WeakMap();
const kits = new WeakMap();

function predict(rgba) {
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
    worker.postMessage({ id, rgba }, [rgba.buffer]);
  });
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
async function enrich(primary, rgba, size) {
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
  const residual = await predict(extra);
  const combined = primary.slice();
  for (let i = 0; i < primary.length; i++)
    combined[i] = Math.max(primary[i], weights[i] * residual[i]);
  return combined;
}
export async function cutout(file, multi = false) {
  const img = new Image(),
    url = URL.createObjectURL(file);
  img.src = url;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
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
        predict(multi ? rgba.slice() : rgba).catch((e) => {
          masks.delete(file);
          throw e;
        }),
      );
    if (multi && !kits.has(file)) {
      kits.set(
        file,
        masks
          .get(file)
          .then((primary) => enrich(primary, rgba, size))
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
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = "destination-in";
  g.imageSmoothingQuality = "high";
  g.drawImage(mask, 0, 0, output.width, output.height);
  g.globalCompositeOperation = "source-over";
  return output;
}
