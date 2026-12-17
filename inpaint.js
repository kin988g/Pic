import { modelManager } from "./onnx-pool.js";

const CACHE_NAME = "pic-inpaint-models-v1";
const MODEL_BLOB_URL = "/__pic-inpaint-model__/weights.onnx";
const MODEL_META_URL = "/__pic-inpaint-model__/meta.json";

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);

function normalizeBox(box, width, height) {
  let x, y, w, h;
  if (Array.isArray(box)) {
    [x, y, w, h] = box;
  } else if (box && typeof box === "object") {
    if (box.enabled === false) return null;
    ({ x, y, w, h } = box);
  } else {
    return null;
  }
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return null;
  }
  const x0 = Math.max(0, Math.min(width, Math.floor(x)));
  const y0 = Math.max(0, Math.min(height, Math.floor(y)));
  const x1 = Math.max(0, Math.min(width, Math.ceil(x + w)));
  const y1 = Math.max(0, Math.min(height, Math.ceil(y + h)));
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Pure function: Merge one or more pixel-space boxes into a single context-padded
 * ROI clamped within [0, width] x [0, height], with inference dimensions capped
 * at targetSize x targetSize.
 */
export function computeInpaintROI(
  boxes,
  width,
  height,
  padRatio = 0.65,
  targetSize = 512,
) {
  const imgW = Math.max(0, Math.floor(Number(width) || 0));
  const imgH = Math.max(0, Math.floor(Number(height) || 0));
  if (!imgW || !imgH || !Array.isArray(boxes) || !boxes.length) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;

  for (const raw of boxes) {
    const b = normalizeBox(raw, imgW, imgH);
    if (!b) continue;
    count++;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  if (!count) return null;

  const unionW = maxX - minX;
  const unionH = maxY - minY;
  const safePad = Number.isFinite(padRatio) ? Math.max(0, padRatio) : 0.65;
  const padX = safePad > 0 ? Math.max(16, Math.round(unionW * safePad)) : 0;
  const padY = safePad > 0 ? Math.max(16, Math.round(unionH * safePad)) : 0;

  const rx0 = Math.max(0, Math.floor(minX - padX));
  const ry0 = Math.max(0, Math.floor(minY - padY));
  const rx1 = Math.min(imgW, Math.ceil(maxX + padX));
  const ry1 = Math.min(imgH, Math.ceil(maxY + padY));
  const rw = rx1 - rx0;
  const rh = ry1 - ry0;

  const safeTarget = Math.max(
    32,
    Math.floor(Number.isFinite(targetSize) ? targetSize : 512),
  );
  const maxSide = Math.max(rw, rh);
  const scale = maxSide > safeTarget ? safeTarget / maxSide : 1;
  const inferWidth = Math.max(1, Math.round(rw * scale));
  const inferHeight = Math.max(1, Math.round(rh * scale));

  return {
    x: rx0,
    y: ry0,
    w: rw,
    h: rh,
    union: { x: minX, y: minY, w: unionW, h: unionH },
    scale,
    inferWidth,
    inferHeight,
    targetSize: safeTarget,
  };
}

function rectsOverlap(a, b) {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  );
}

/**
 * Group nearby boxes whose padded ROIs overlap so distant regions (e.g. top-right
 * badge + bottom-left watermark) are inpainted independently at higher resolution.
 */
export function groupBoxesIntoROIs(
  boxes,
  width,
  height,
  padRatio = 0.65,
  targetSize = 512,
) {
  if (!Array.isArray(boxes) || !boxes.length) return [];
  const valid = [];
  for (const raw of boxes) {
    const b = normalizeBox(raw, width, height);
    if (b) valid.push(b);
  }
  if (!valid.length) return [];

  const groups = valid.map((b) => ({
    boxes: [b],
    roi: computeInpaintROI([b], width, height, padRatio, targetSize),
  }));

  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < groups.length; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (rectsOverlap(groups[i].roi, groups[j].roi)) {
          groups[i].boxes.push(...groups[j].boxes);
          groups[i].roi = computeInpaintROI(
            groups[i].boxes,
            width,
            height,
            padRatio,
            targetSize,
          );
          groups.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }
  return groups;
}

/**
 * Pure function: Offline structure-guided diffusion inpainting (simplified Telea
 * FMM + multi-pass boundary-anchored bilateral Gauss-Seidel smoothing).
 *
 * - Strictly preserves every known pixel (mask[i] === 0) untouched.
 * - Uses BFS distance layers to initialize masked pixels outside-in with
 *   damped first-order gradient extrapolation and isophote-aligned weighting.
 * - Refines the interior with alternating-order bilateral Gauss-Seidel passes
 *   to eliminate medial-axis seams while keeping structural edges sharp.
 */
export function inpaintDiffusion(rgba, mask, width, height, iterations = 6) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const n = w * h;
  if (!n) return new Uint8ClampedArray(0);
  if (!rgba || rgba.length < n * 4) {
    throw new Error("Invalid RGBA buffer length for inpaintDiffusion");
  }
  if (!mask || mask.length < n) {
    throw new Error("Invalid mask buffer length for inpaintDiffusion");
  }

  const out = new Uint8ClampedArray(rgba);
  const known = new Uint8Array(n);
  const dist = new Int32Array(n);
  dist.fill(-1);

  let holeCount = 0;
  let knownCount = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) {
      holeCount++;
    } else {
      known[i] = 1;
      dist[i] = 0;
      knownCount++;
    }
  }
  if (holeCount === 0 || knownCount === 0) return out;

  // Working float32 RGB buffer to avoid rounding drift across layers & iterations
  const buf = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    if (!known[i]) continue;
    const o = i * 4;
    const b = i * 3;
    buf[b] = rgba[o];
    buf[b + 1] = rgba[o + 1];
    buf[b + 2] = rgba[o + 2];
  }

  // Stage 1: Multi-source BFS distance field from boundary into hole interior
  const order = new Int32Array(holeCount);
  let tail = 0;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (known[p]) continue;
      if (
        (x > 0 && known[p - 1]) ||
        (x + 1 < w && known[p + 1]) ||
        (y > 0 && known[p - w]) ||
        (y + 1 < h && known[p + w])
      ) {
        dist[p] = 1;
        order[tail++] = p;
      }
    }
  }

  let head = 0;
  while (head < tail) {
    const p = order[head++];
    const dNext = dist[p] + 1;
    const x = p % w;
    const y = (p - x) / w;

    if (x > 0 && dist[p - 1] === -1) {
      dist[p - 1] = dNext;
      order[tail++] = p - 1;
    }
    if (x + 1 < w && dist[p + 1] === -1) {
      dist[p + 1] = dNext;
      order[tail++] = p + 1;
    }
    if (y > 0 && dist[p - w] === -1) {
      dist[p - w] = dNext;
      order[tail++] = p - w;
    }
    if (y + 1 < h && dist[p + w] === -1) {
      dist[p + w] = dNext;
      order[tail++] = p + w;
    }
  }

  // Fallback for any disconnected masked pixel not reachable by 4-connectivity
  if (tail < holeCount) {
    for (let i = 0; i < n; i++) {
      if (dist[i] === -1) {
        dist[i] = 1;
        order[tail++] = i;
      }
    }
  }

  // Stage 2: Outside-in Telea-style gradient-guided & isophote-weighted initialization
  const radius = 2;
  for (let idx = 0; idx < tail; idx++) {
    const p = order[idx];
    const x = p % w;
    const y = (p - x) / w;
    const dp = dist[p];

    const yMin = Math.max(0, y - radius);
    const yMax = Math.min(h - 1, y + radius);
    const xMin = Math.max(0, x - radius);
    const xMax = Math.min(w - 1, x + radius);

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumW = 0;

    for (let qy = yMin; qy <= yMax; qy++) {
      const qRow = qy * w;
      const dy = y - qy;
      for (let qx = xMin; qx <= xMax; qx++) {
        const q = qRow + qx;
        if (!known[q]) continue;
        const dx = x - qx;
        const r2 = dx * dx + dy * dy;
        if (r2 === 0) continue;
        const r = Math.sqrt(r2);

        const qb = q * 3;
        const qr = buf[qb];
        const qg = buf[qb + 1];
        const qbl = buf[qb + 2];

        // Local gradient at q computed solely from already-known neighbors
        const hasL = qx > 0 && known[q - 1];
        const hasR = qx + 1 < w && known[q + 1];
        const hasU = qy > 0 && known[q - w];
        const hasD = qy + 1 < h && known[q + w];

        let gxR = 0,
          gxG = 0,
          gxB = 0;
        if (hasL && hasR) {
          const lb = (q - 1) * 3;
          const rb = (q + 1) * 3;
          gxR = 0.5 * (buf[rb] - buf[lb]);
          gxG = 0.5 * (buf[rb + 1] - buf[lb + 1]);
          gxB = 0.5 * (buf[rb + 2] - buf[lb + 2]);
        } else if (hasR) {
          const rb = (q + 1) * 3;
          gxR = buf[rb] - qr;
          gxG = buf[rb + 1] - qg;
          gxB = buf[rb + 2] - qbl;
        } else if (hasL) {
          const lb = (q - 1) * 3;
          gxR = qr - buf[lb];
          gxG = qg - buf[lb + 1];
          gxB = qbl - buf[lb + 2];
        }

        let gyR = 0,
          gyG = 0,
          gyB = 0;
        if (hasU && hasD) {
          const ub = (q - w) * 3;
          const db = (q + w) * 3;
          gyR = 0.5 * (buf[db] - buf[ub]);
          gyG = 0.5 * (buf[db + 1] - buf[ub + 1]);
          gyB = 0.5 * (buf[db + 2] - buf[ub + 2]);
        } else if (hasD) {
          const db = (q + w) * 3;
          gyR = buf[db] - qr;
          gyG = buf[db + 1] - qg;
          gyB = buf[db + 2] - qbl;
        } else if (hasU) {
          const ub = (q - w) * 3;
          gyR = qr - buf[ub];
          gyG = qg - buf[ub + 1];
          gyB = qbl - buf[ub + 2];
        }

        // Luminance gradient & isophote tangent direction (-lgy, lgx)
        const lgx = 0.299 * gxR + 0.587 * gxG + 0.114 * gxB;
        const lgy = 0.299 * gyR + 0.587 * gyG + 0.114 * gyB;
        const gradNorm = Math.hypot(lgx, lgy);

        // Soft damping keeps linear/diagonal gradients accurate while preventing overshoot at hard edges
        const gradDamp = 1 / (1 + gradNorm * 0.025);
        const estR = clamp255(qr + (gxR * dx + gyR * dy) * gradDamp);
        const estG = clamp255(qg + (gxG * dx + gyG * dy) * gradDamp);
        const estB = clamp255(qbl + (gxB * dx + gyB * dy) * gradDamp);

        const wDist = 1 / (r2 * r);
        let wDir = 1.0;
        if (gradNorm > 0.5) {
          const tx = -lgy / gradNorm;
          const ty = lgx / gradNorm;
          const align = Math.abs((dx * tx + dy * ty) / r);
          wDir = 0.2 + 0.8 * align;
        }
        const wLev =
          dist[q] === 0 ? 1.5 : 1 / (1 + Math.max(0, dp - dist[q]));

        const weight = wDist * wDir * wLev;
        sumR += estR * weight;
        sumG += estG * weight;
        sumB += estB * weight;
        sumW += weight;
      }
    }

    const pb = p * 3;
    if (sumW > 0) {
      buf[pb] = sumR / sumW;
      buf[pb + 1] = sumG / sumW;
      buf[pb + 2] = sumB / sumW;
    } else {
      buf[pb] = rgba[p * 4];
      buf[pb + 1] = rgba[p * 4 + 1];
      buf[pb + 2] = rgba[p * 4 + 2];
    }
    known[p] = 1;
  }

  // Stage 3: Multi-pass boundary-continuous bilateral Gauss-Seidel diffusion
  // Strictly updates only masked pixels (indices in `order`); mask===0 pixels remain locked.
  const passes = Math.max(
    0,
    Math.min(24, Math.round(Number.isFinite(iterations) ? iterations : 6)),
  );
  const invTwoSigma2 = 1 / (2 * 42 * 42);
  const nbrOffsets = [
    [-1, 0, 1.0],
    [1, 0, 1.0],
    [0, -1, 1.0],
    [0, 1, 1.0],
    [-1, -1, 0.5],
    [1, -1, 0.5],
    [-1, 1, 0.5],
    [1, 1, 0.5],
  ];

  for (let it = 0; it < passes; it++) {
    const reverse = (it & 1) === 1;
    for (let k = 0; k < tail; k++) {
      const p = order[reverse ? tail - 1 - k : k];
      const x = p % w;
      const y = (p - x) / w;
      const pb = p * 3;
      const cr = buf[pb];
      const cg = buf[pb + 1];
      const cb = buf[pb + 2];

      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accW = 0;

      for (let m = 0; m < 8; m++) {
        const nx = x + nbrOffsets[m][0];
        const ny = y + nbrOffsets[m][1];
        if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
        const q = ny * w + nx;
        const qb = q * 3;
        const nr = buf[qb];
        const ng = buf[qb + 1];
        const nb = buf[qb + 2];

        const dr = nr - cr;
        const dg = ng - cg;
        const db = nb - cb;
        const diff2 = dr * dr + dg * dg + db * db;
        const wRange = 0.08 + 0.92 * Math.exp(-diff2 * invTwoSigma2);
        const wAnchor = mask[q] ? 1.0 : 1.4;
        const weight = nbrOffsets[m][2] * wRange * wAnchor;

        accR += nr * weight;
        accG += ng * weight;
        accB += nb * weight;
        accW += weight;
      }

      if (accW > 0) {
        buf[pb] = accR / accW;
        buf[pb + 1] = accG / accW;
        buf[pb + 2] = accB / accW;
      }
    }
  }

  // Stage 4: Write back ONLY masked pixels; mask === 0 remains bit-exact
  for (let idx = 0; idx < tail; idx++) {
    const p = order[idx];
    const pb = p * 3;
    const o = p * 4;
    out[o] = Math.round(clamp255(buf[pb]));
    out[o + 1] = Math.round(clamp255(buf[pb + 1]));
    out[o + 2] = Math.round(clamp255(buf[pb + 2]));
    out[o + 3] = rgba[o + 3] > 0 ? rgba[o + 3] : 255;
  }

  return out;
}

/**
 * Pure function: Feather-blend a repaired patch (srcRgba) back into the original
 * ROI (dstRgba) using smoothstep attenuation outside mask===1 over `featherPx`.
 *
 * - Inside mask (mask[i] > 0): 100% srcRgba (no old artifacts bleed back).
 * - Transition ring (0 < dist < featherPx outside mask): cubic smoothstep blend.
 * - Outside feather ring (dist >= featherPx): 100% original dstRgba untouched.
 */
export function featherBlendPatch(
  dstRgba,
  srcRgba,
  mask,
  width,
  height,
  featherPx = 4,
) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const n = w * h;
  if (!n) return new Uint8ClampedArray(0);
  if (!dstRgba || dstRgba.length < n * 4 || !srcRgba || srcRgba.length < n * 4) {
    throw new Error("Invalid RGBA buffer length for featherBlendPatch");
  }
  if (!mask || mask.length < n) {
    throw new Error("Invalid mask buffer length for featherBlendPatch");
  }

  const radius = Number.isFinite(featherPx) ? Math.max(0, featherPx) : 4;
  const out = new Uint8ClampedArray(dstRgba);

  if (radius <= 0) {
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      const o = i * 4;
      out[o] = srcRgba[o];
      out[o + 1] = srcRgba[o + 1];
      out[o + 2] = srcRgba[o + 2];
      out[o + 3] = srcRgba[o + 3];
    }
    return out;
  }

  // Nearest-source BFS propagating exact Euclidean distance up to `radius`
  const maxStep = Math.ceil(radius);
  const srcX = new Int32Array(n).fill(-1);
  const srcY = new Int32Array(n).fill(-1);
  const distSq = new Float32Array(n);
  distSq.fill(Infinity);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (!mask[p]) continue;
      srcX[p] = x;
      srcY[p] = y;
      distSq[p] = 0;
      // Only seed mask boundary pixels to keep BFS tiny and fast
      if (
        (x > 0 && !mask[p - 1]) ||
        (x + 1 < w && !mask[p + 1]) ||
        (y > 0 && !mask[p - w]) ||
        (y + 1 < h && !mask[p + w])
      ) {
        queue[tail++] = p;
      }
    }
  }

  const limitSq = maxStep * maxStep;
  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
    [-1, -1],
    [1, -1],
    [-1, 1],
    [1, 1],
  ];

  while (head < tail) {
    const p = queue[head++];
    const x = p % w;
    const y = (p - x) / w;
    const ox = srcX[p];
    const oy = srcY[p];

    for (let d = 0; d < 8; d++) {
      const nx = x + dirs[d][0];
      const ny = y + dirs[d][1];
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      const q = ny * w + nx;
      if (mask[q]) continue;
      const dx = nx - ox;
      const dy = ny - oy;
      const d2 = dx * dx + dy * dy;
      if (d2 >= limitSq) continue;
      if (d2 < distSq[q]) {
        distSq[q] = d2;
        srcX[q] = ox;
        srcY[q] = oy;
        queue[tail++] = q;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    let alpha = 0;
    if (mask[i]) {
      alpha = 1;
    } else if (distSq[i] < radius * radius) {
      const t = Math.sqrt(distSq[i]) / radius;
      // Cubic smoothstep descending from 1 at mask border to 0 at featherPx
      alpha = 1 - (3 * t * t - 2 * t * t * t);
    } else {
      continue;
    }

    const o = i * 4;
    if (alpha >= 1) {
      out[o] = srcRgba[o];
      out[o + 1] = srcRgba[o + 1];
      out[o + 2] = srcRgba[o + 2];
      out[o + 3] = srcRgba[o + 3];
    } else {
      const inv = 1 - alpha;
      out[o] = Math.round(dstRgba[o] * inv + srcRgba[o] * alpha);
      out[o + 1] = Math.round(dstRgba[o + 1] * inv + srcRgba[o + 1] * alpha);
      out[o + 2] = Math.round(dstRgba[o + 2] * inv + srcRgba[o + 2] * alpha);
      out[o + 3] = Math.round(dstRgba[o + 3] * inv + srcRgba[o + 3] * alpha);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// ONNX AI Inpainting Worker, Cache Storage Persistence & onnx-pool Integration
// ---------------------------------------------------------------------------

let engine = null; // { worker, pending }
let jobCounter = 0;
let cachedWeights = null; // { blob, name, bytes, key }
let lastDevice = null;
let modelVersion = 0;
let cacheChecked = false;

function openCache() {
  if (!globalThis.caches) return null;
  return caches.open(CACHE_NAME);
}

function submitWorker(payload, transfers = []) {
  if (!engine) {
    const worker = new Worker(
      new URL("./inpaint.worker.js", import.meta.url),
      { type: "module" },
    );
    const pending = new Map();
    worker.onmessage = ({ data }) => {
      const job = pending.get(data.id);
      if (!job) return;
      pending.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    worker.onerror = () => {
      worker.terminate();
      engine = null;
      for (const job of pending.values()) {
        job.reject(new Error("AI 修复推理线程异常终止"));
      }
      pending.clear();
    };
    engine = { worker, pending };
  }
  const { worker, pending } = engine;
  return new Promise((resolve, reject) => {
    const id = ++jobCounter;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload }, transfers);
  });
}

export async function releaseInpaintEngine() {
  if (!engine) return;
  const active = engine;
  engine = null;
  lastDevice = null;
  try {
    const id = ++jobCounter;
    await Promise.race([
      new Promise((resolve) => {
        active.pending.set(id, { resolve, reject: resolve });
        active.worker.postMessage({ id, type: "release" });
      }),
      new Promise((resolve) => setTimeout(resolve, 600)),
    ]);
  } catch {
    // Ignore errors during worker shutdown.
  } finally {
    active.worker.terminate();
    for (const job of active.pending.values()) {
      job.reject(new Error("AI 修复模型已释放"));
    }
    active.pending.clear();
  }
}

modelManager.register("inpaint", {
  release: releaseInpaintEngine,
});

export function getInpaintModelVersion() {
  return modelVersion;
}

export function hasInpaintModel() {
  return !!cachedWeights;
}

export async function getInpaintModelInfo() {
  if (!cachedWeights && !cacheChecked) {
    cacheChecked = true;
    try {
      const cache = await openCache();
      if (cache) {
        const [blobResp, metaResp] = await Promise.all([
          cache.match(MODEL_BLOB_URL),
          cache.match(MODEL_META_URL),
        ]);
        if (blobResp) {
          const blob = await blobResp.blob();
          const meta = metaResp ? await metaResp.json().catch(() => ({})) : {};
          if (blob.size > 1024) {
            cachedWeights = {
              blob,
              name: meta.name || "inpaint.onnx",
              bytes: blob.size,
              key: `${meta.name || "inpaint.onnx"}:${blob.size}`,
            };
          }
        }
      }
    } catch {
      // Cache Storage unavailable or corrupted; stay in offline diffusion mode.
    }
  }
  if (!cachedWeights) {
    return { ready: false, name: "", bytes: 0, device: lastDevice };
  }
  return {
    ready: true,
    name: cachedWeights.name,
    bytes: cachedWeights.bytes,
    device: lastDevice,
  };
}

export async function loadInpaintModel(file) {
  if (!file || typeof file.arrayBuffer !== "function") {
    throw new Error("请选择有效的本地 .onnx 修复模型文件");
  }
  const name = String(file.name || "inpaint.onnx").trim() || "inpaint.onnx";
  if (!/\.onnx$/i.test(name)) {
    throw new Error("仅支持 .onnx 模型文件（如 lama_fp32.onnx / migan_pipeline_v2.onnx）");
  }
  if (!Number.isFinite(file.size) || file.size < 1024) {
    throw new Error("模型文件过小或已损坏");
  }

  const buffer = await file.arrayBuffer();
  const blob = new Blob([buffer], { type: "application/octet-stream" });
  await modelManager.release("inpaint");

  cachedWeights = {
    blob,
    name,
    bytes: blob.size,
    key: `${name}:${blob.size}:${Date.now()}`,
  };
  cacheChecked = true;
  modelVersion++;

  let warning = "";
  try {
    const cache = await openCache();
    if (cache) {
      await Promise.all([
        cache.put(MODEL_BLOB_URL, new Response(blob)),
        cache.put(
          MODEL_META_URL,
          new Response(
            JSON.stringify({ name, bytes: blob.size, savedAt: Date.now() }),
            { headers: { "content-type": "application/json" } },
          ),
        ),
      ]);
    } else {
      warning = "模型已载入（当前环境不支持持久化缓存，刷新后需重新选择）";
    }
  } catch {
    warning = "模型可用，但浏览器未能保存缓存（刷新后需重新载入）";
  }

  return { name, bytes: blob.size, warning };
}

export async function removeInpaintModel() {
  await modelManager.release("inpaint");
  cachedWeights = null;
  cacheChecked = true;
  lastDevice = null;
  modelVersion++;
  try {
    if (globalThis.caches) await caches.delete(CACHE_NAME);
  } catch {
    // Ignore storage deletion errors.
  }
}

function regionsToPixelBoxes(regions, width, height, normalized) {
  if (!Array.isArray(regions) || !regions.length) return [];
  const boxes = [];
  for (const r of regions) {
    if (!r || typeof r !== "object" || r.enabled === false) continue;
    if (normalized) {
      if (
        !Number.isFinite(r.x) ||
        !Number.isFinite(r.y) ||
        !Number.isFinite(r.w) ||
        !Number.isFinite(r.h) ||
        r.w <= 0 ||
        r.h <= 0
      ) {
        continue;
      }
      const padX =
        r.source === "ocr" ? Math.max(3, Math.round(r.h * height * 0.14)) : 2;
      const padY =
        r.source === "ocr" ? Math.max(3, Math.round(r.h * height * 0.14)) : 2;
      const x = Math.max(0, Math.floor(r.x * width) - padX);
      const y = Math.max(0, Math.floor(r.y * height) - padY);
      const rw = Math.min(width, Math.round((r.x + r.w) * width) + padX) - x;
      const rh = Math.min(height, Math.round((r.y + r.h) * height) + padY) - y;
      if (rw > 0 && rh > 0) boxes.push({ x, y, w: rw, h: rh });
    } else {
      const b = normalizeBox(r, width, height);
      if (b) boxes.push(b);
    }
  }
  return boxes;
}

function buildCropBounds(crop, width, height) {
  if (!crop || typeof crop !== "object") {
    return { x0: 0, y0: 0, x1: width, y1: height };
  }
  const top = Math.max(0, Math.round((Number(crop.top) || 0) * height));
  const bottom = Math.max(0, Math.round((Number(crop.bottom) || 0) * height));
  const left = Math.max(0, Math.round((Number(crop.left) || 0) * width));
  const right = Math.max(0, Math.round((Number(crop.right) || 0) * width));
  return {
    x0: Math.min(width, left),
    y0: Math.min(height, top),
    x1: Math.max(0, width - right),
    y1: Math.max(0, height - bottom),
  };
}

function buildMaskForROI(roi, boxes, cropBounds) {
  const mask = new Uint8Array(roi.w * roi.h);
  let count = 0;
  for (const b of boxes) {
    const x0 = Math.max(roi.x, b.x, cropBounds.x0);
    const y0 = Math.max(roi.y, b.y, cropBounds.y0);
    const x1 = Math.min(roi.x + roi.w, b.x + b.w, cropBounds.x1);
    const y1 = Math.min(roi.y + roi.h, b.y + b.h, cropBounds.y1);
    if (x1 <= x0 || y1 <= y0) continue;
    for (let py = y0; py < y1; py++) {
      const row = (py - roi.y) * roi.w;
      for (let px = x0; px < x1; px++) {
        const idx = row + (px - roi.x);
        if (!mask[idx]) {
          mask[idx] = 1;
          count++;
        }
      }
    }
  }
  return { mask, count };
}

function downsampleMask(srcMask, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return srcMask;
  const out = new Uint8Array(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.max(0, Math.floor(y * scaleY));
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.max(0, Math.floor(x * scaleX));
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((x + 1) * scaleX)));
      let hit = 0;
      for (let sy = sy0; sy < sy1 && !hit; sy++) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          if (srcMask[row + sx]) {
            hit = 1;
            break;
          }
        }
      }
      out[y * dstW + x] = hit;
    }
  }
  return out;
}

function createCanvas(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function putRgba(ctx, data, w, h, x = 0, y = 0) {
  if (typeof ImageData === "function") {
    ctx.putImageData(new ImageData(data, w, h), x, y);
  } else {
    const img = ctx.createImageData(w, h);
    img.data.set(data);
    ctx.putImageData(img, x, y);
  }
}

/**
 * Unified async entry point for region inpainting.
 * - Uses local ONNX LaMa / MI-GAN model in `inpaint.worker.js` when loaded,
 *   coordinated via `modelManager.acquire("inpaint")` to avoid GPU/RAM OOM.
 * - Automatically and seamlessly falls back to `inpaintDiffusion` when no ONNX
 *   model is loaded or if ONNX inference fails.
 */
export async function inpaintRegions(sourceCanvas, regions, options = {}) {
  const width = sourceCanvas?.naturalWidth || sourceCanvas?.width || 0;
  const height = sourceCanvas?.naturalHeight || sourceCanvas?.height || 0;
  if (!width || !height) return sourceCanvas;

  const {
    normalized = true,
    crop = null,
    padRatio = 0.65,
    targetSize = 512,
    featherPx = 4,
    iterations = 6,
    forceDiffusion = false,
  } = options;

  const pixelBoxes = regionsToPixelBoxes(regions, width, height, normalized);
  if (!pixelBoxes.length) return sourceCanvas;

  const cropBounds = buildCropBounds(crop, width, height);
  const groups = groupBoxesIntoROIs(
    pixelBoxes,
    width,
    height,
    padRatio,
    targetSize,
  );
  if (!groups.length) return sourceCanvas;

  const out = createCanvas(width, height);
  const outCtx = out.getContext("2d", { willReadFrequently: true });
  outCtx.drawImage(sourceCanvas, 0, 0, width, height);

  // Check if an ONNX inpainting model is available (memory or Cache Storage)
  let useOnnx = false;
  if (!forceDiffusion && typeof Worker !== "undefined") {
    const info = await getInpaintModelInfo();
    useOnnx = info.ready && !!cachedWeights?.blob;
  }

  for (const group of groups) {
    const { roi, boxes } = group;
    const { mask: fullMask, count } = buildMaskForROI(roi, boxes, cropBounds);
    if (!count) continue;

    const origPatch = outCtx.getImageData(roi.x, roi.y, roi.w, roi.h).data;
    const needResize = roi.inferWidth !== roi.w || roi.inferHeight !== roi.h;

    let workRgba = origPatch;
    let workMask = fullMask;
    let workW = roi.w;
    let workH = roi.h;

    if (needResize) {
      workW = roi.inferWidth;
      workH = roi.inferHeight;
      const small = createCanvas(workW, workH);
      const sCtx = small.getContext("2d", { willReadFrequently: true });
      sCtx.imageSmoothingEnabled = true;
      sCtx.imageSmoothingQuality = "high";
      sCtx.drawImage(out, roi.x, roi.y, roi.w, roi.h, 0, 0, workW, workH);
      workRgba = sCtx.getImageData(0, 0, workW, workH).data;
      small.width = 0;
      workMask = downsampleMask(fullMask, roi.w, roi.h, workW, workH);
    }

    let repairedSmall = null;
    if (useOnnx && cachedWeights?.blob) {
      try {
        await modelManager.acquire("inpaint");
        const rgbaCopy = new Uint8ClampedArray(workRgba);
        const maskCopy = new Uint8Array(workMask);
        const reply = await submitWorker(
          {
            type: "infer",
            rgba: rgbaCopy,
            mask: maskCopy,
            width: workW,
            height: workH,
            modelKey: cachedWeights.key,
            weights: cachedWeights.blob,
            fileName: cachedWeights.name,
          },
          [rgbaCopy.buffer, maskCopy.buffer],
        );
        if (reply?.device) lastDevice = reply.device;
        if (reply?.rgba && reply.rgba.length === workW * workH * 4) {
          repairedSmall = reply.rgba;
        }
      } catch (err) {
        console.warn("AI ONNX 修复回退到结构扩散引擎：", err);
        useOnnx = false;
      }
    }

    if (!repairedSmall) {
      repairedSmall = inpaintDiffusion(
        workRgba,
        workMask,
        workW,
        workH,
        iterations,
      );
    }

    let repairedFull = repairedSmall;
    if (needResize) {
      const smallOut = createCanvas(workW, workH);
      putRgba(smallOut.getContext("2d"), repairedSmall, workW, workH, 0, 0);
      const fullOut = createCanvas(roi.w, roi.h);
      const fCtx = fullOut.getContext("2d", { willReadFrequently: true });
      fCtx.imageSmoothingEnabled = true;
      fCtx.imageSmoothingQuality = "high";
      fCtx.drawImage(smallOut, 0, 0, workW, workH, 0, 0, roi.w, roi.h);
      repairedFull = fCtx.getImageData(0, 0, roi.w, roi.h).data;
      smallOut.width = 0;
      fullOut.width = 0;
    }

    const blended = featherBlendPatch(
      origPatch,
      repairedFull,
      fullMask,
      roi.w,
      roi.h,
      featherPx,
    );

    // Protect crop margins strictly so feathering never leaks into cropped borders
    if (crop) {
      for (let py = 0; py < roi.h; py++) {
        const gy = roi.y + py;
        const outsideY = gy < cropBounds.y0 || gy >= cropBounds.y1;
        for (let px = 0; px < roi.w; px++) {
          const gx = roi.x + px;
          if (outsideY || gx < cropBounds.x0 || gx >= cropBounds.x1) {
            const o = (py * roi.w + px) * 4;
            blended[o] = origPatch[o];
            blended[o + 1] = origPatch[o + 1];
            blended[o + 2] = origPatch[o + 2];
            blended[o + 3] = origPatch[o + 3];
          }
        }
      }
    }

    putRgba(outCtx, blended, roi.w, roi.h, roi.x, roi.y);
  }

  return out;
}
