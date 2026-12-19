import { modelManager } from "./onnx-pool.js";
import {
  bytesToBase64,
  hasBridgeCapability,
  invokeBridgeTask,
} from "./ai-bridge.js";
import { isValidOnnxHeader } from "./model-spec.js";

export const UPSCALE_MAX_EDGE = 2400;
export const DEFAULT_UPSCALE = Object.freeze({
  mode: "off",
  denoise: 25,
  scale: 2,
});

const VALID_MODES = new Set(["off", "auto", "on"]);
const AUTO_TRIGGER_RATIO = 0.85;
const DEFAULT_TILE_SIZE = 256;
const DEFAULT_TILE_OVERLAP = 16;
const MAX_CACHED_CANVASES = 6;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function normalizeUpscale(value) {
  const v = value && typeof value === "object" ? value : {};
  const mode = VALID_MODES.has(v.mode) ? v.mode : DEFAULT_UPSCALE.mode;
  const rawDenoise = v.denoise;
  const denoise =
    typeof rawDenoise === "number" && Number.isFinite(rawDenoise)
      ? Math.round(clamp(rawDenoise, 0, 100))
      : DEFAULT_UPSCALE.denoise;
  return {
    mode,
    denoise,
    scale: 2,
  };
}

export function shouldUpscale(srcW, srcH, targetSize, mode = "off") {
  const w = Number(srcW);
  const h = Number(srcH);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return false;
  }
  const resolvedMode =
    typeof mode === "string"
      ? VALID_MODES.has(mode)
        ? mode
        : "off"
      : normalizeUpscale(mode).mode;
  if (resolvedMode === "off") return false;

  const maxEdge = Math.max(w, h);
  if (maxEdge >= UPSCALE_MAX_EDGE) return false;
  if (resolvedMode === "on") return true;

  const target = Number(targetSize);
  if (!Number.isFinite(target) || target <= 0) return false;
  return maxEdge < target * AUTO_TRIGGER_RATIO;
}

export function upscaleSignature(settings, targetSize = 0) {
  const cfg = normalizeUpscale(settings);
  const modelTag = loadedModel
    ? `onnx:${loadedModel.id}`
    : storedMeta
      ? `onnx:${storedMeta.id}`
      : "edge2x";
  return `${cfg.mode}|d${cfg.denoise}|s${cfg.scale}|t${Math.round(Number(targetSize) || 0)}|${modelTag}`;
}

// ---------------------------------------------------------------------------
// 1. Tile scheduler & overlap feather blending (pure functions)
// ---------------------------------------------------------------------------

function planAxis(length, tileSize, overlap) {
  if (length <= tileSize) {
    return [{ start: 0, size: length, padStart: 0, padEnd: 0 }];
  }
  const stride = Math.max(1, tileSize - overlap);
  const slices = [];
  let start = 0;
  while (start < length) {
    const end = Math.min(length, start + tileSize);
    const size = end - start;
    const padStart = start > 0 ? overlap : 0;
    const padEnd = end < length ? overlap : 0;
    slices.push({ start, size, padStart, padEnd });
    if (end >= length) break;
    start += stride;
  }
  return slices;
}

export function planTiles(
  width,
  height,
  tileSize = DEFAULT_TILE_SIZE,
  overlap = DEFAULT_TILE_OVERLAP,
) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return [];
  const tSize = Math.max(1, Math.floor(Number(tileSize) || DEFAULT_TILE_SIZE));
  const rawOv = Number.isFinite(Number(overlap))
    ? Math.floor(Number(overlap))
    : DEFAULT_TILE_OVERLAP;
  const ov = tSize <= 1 ? 0 : clamp(rawOv, 0, Math.floor(tSize / 2));

  const xs = planAxis(w, tSize, ov);
  const ys = planAxis(h, tSize, ov);
  const tiles = [];
  for (const row of ys) {
    for (const col of xs) {
      tiles.push({
        sx: col.start,
        sy: row.start,
        sw: col.size,
        sh: row.size,
        padL: col.padStart,
        padT: row.padStart,
        padR: col.padEnd,
        padB: row.padEnd,
      });
    }
  }
  return tiles;
}

export function blendTileToOutput(
  dstRgba,
  dstW,
  dstH,
  tileRgba,
  tileInfo,
  scale = 2,
) {
  if (!dstRgba || !tileRgba || !tileInfo) return dstRgba;
  const s = Math.max(1, Math.round(Number(scale) || 2));
  const ox = tileInfo.sx * s;
  const oy = tileInfo.sy * s;
  const tw = tileInfo.sw * s;
  const th = tileInfo.sh * s;
  const pL = (tileInfo.padL || 0) * s;
  const pT = (tileInfo.padT || 0) * s;
  const pR = (tileInfo.padR || 0) * s;
  const pB = (tileInfo.padB || 0) * s;

  const isFloat =
    dstRgba instanceof Float32Array || dstRgba instanceof Float64Array;

  const wxLUT = new Float32Array(tw);
  for (let lx = 0; lx < tw; lx++) {
    let wx = 1;
    if (pL > 0 && lx < pL) wx = Math.min(wx, (lx + 0.5) / pL);
    if (pR > 0 && lx >= tw - pR) wx = Math.min(wx, (tw - lx - 0.5) / pR);
    wxLUT[lx] = wx;
  }

  for (let ly = 0; ly < th; ly++) {
    const gy = oy + ly;
    if (gy < 0 || gy >= dstH) continue;
    let wy = 1;
    if (pT > 0 && ly < pT) wy = Math.min(wy, (ly + 0.5) / pT);
    if (pB > 0 && ly >= th - pB) wy = Math.min(wy, (th - ly - 0.5) / pB);

    const dstRow = gy * dstW;
    const srcRow = ly * tw;
    for (let lx = 0; lx < tw; lx++) {
      const gx = ox + lx;
      if (gx < 0 || gx >= dstW) continue;
      const w = wxLUT[lx] * wy;
      if (w <= 0) continue;
      const di = (dstRow + gx) * 4;
      const si = (srcRow + lx) * 4;
      if (isFloat) {
        dstRgba[di] += tileRgba[si] * w;
        dstRgba[di + 1] += tileRgba[si + 1] * w;
        dstRgba[di + 2] += tileRgba[si + 2] * w;
        dstRgba[di + 3] += tileRgba[si + 3] * w;
      } else if (w >= 0.999999) {
        dstRgba[di] = tileRgba[si];
        dstRgba[di + 1] = tileRgba[si + 1];
        dstRgba[di + 2] = tileRgba[si + 2];
        dstRgba[di + 3] = tileRgba[si + 3];
      } else {
        dstRgba[di] = Math.round(dstRgba[di] + tileRgba[si] * w);
        dstRgba[di + 1] = Math.round(dstRgba[di + 1] + tileRgba[si + 1] * w);
        dstRgba[di + 2] = Math.round(dstRgba[di + 2] + tileRgba[si + 2] * w);
        dstRgba[di + 3] = Math.round(dstRgba[di + 3] + tileRgba[si + 3] * w);
      }
    }
  }
  return dstRgba;
}

// ---------------------------------------------------------------------------
// 2. Zero-dependency offline 2x Edge-Directed Super-Resolution + Bilateral Denoise
// ---------------------------------------------------------------------------

// Fast 3x3 edge-preserving bilateral denoise. Smooths flat-surface JPEG block/
// mosquito noise while strictly preserving hard part contours and lettering.
export function bilateralDenoise3x3(rgba, width, height, denoise = 25) {
  const strength = clamp(Number(denoise) || 0, 0, 100);
  if (strength <= 0 || !rgba || width <= 0 || height <= 0) {
    return rgba instanceof Uint8ClampedArray
      ? rgba
      : new Uint8ClampedArray(rgba);
  }
  const d = strength / 100;
  const sigmaR = 8 + d * 30;
  const invTwoSigma2 = 1 / (2 * sigmaR * sigmaR);
  const mix = Math.min(1, 0.15 + d * 0.85);

  // Precompute range weight LUT indexed by quantized mean squared RGB diff (0..65025 -> /4)
  const lutSize = 16257;
  const rangeLUT = new Float32Array(lutSize);
  for (let i = 0; i < lutSize; i++) {
    rangeLUT[i] = Math.exp(-i * 4 * invTwoSigma2);
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const maxX = width - 1;
  const maxY = height - 1;

  for (let y = 0; y < height; y++) {
    const ym = y > 0 ? y - 1 : 0;
    const yp = y < maxY ? y + 1 : maxY;
    const rowM = ym * width;
    const row0 = y * width;
    const rowP = yp * width;

    for (let x = 0; x < width; x++) {
      const ci = (row0 + x) * 4;
      const ca = rgba[ci + 3];
      out[ci + 3] = ca;
      if (ca === 0) {
        out[ci] = rgba[ci];
        out[ci + 1] = rgba[ci + 1];
        out[ci + 2] = rgba[ci + 2];
        continue;
      }

      const r0 = rgba[ci];
      const g0 = rgba[ci + 1];
      const b0 = rgba[ci + 2];
      let sumR = r0;
      let sumG = g0;
      let sumB = b0;
      let sumW = 1;

      const xm = x > 0 ? x - 1 : 0;
      const xp = x < maxX ? x + 1 : maxX;

      // 8 neighbors with spatial weights: orthogonal 0.75, diagonal 0.5
      const neighbors = [
        (rowM + xm) * 4,
        0.5,
        (rowM + x) * 4,
        0.75,
        (rowM + xp) * 4,
        0.5,
        (row0 + xm) * 4,
        0.75,
        (row0 + xp) * 4,
        0.75,
        (rowP + xm) * 4,
        0.5,
        (rowP + x) * 4,
        0.75,
        (rowP + xp) * 4,
        0.5,
      ];

      for (let k = 0; k < 16; k += 2) {
        const ni = neighbors[k];
        const na = rgba[ni + 3];
        if (na === 0) continue;
        const nr = rgba[ni];
        const ng = rgba[ni + 1];
        const nb = rgba[ni + 2];
        const dr = nr - r0;
        const dg = ng - g0;
        const db = nb - b0;
        const meanDist2 = (dr * dr + dg * dg + db * db) / 3;
        const lutIdx = Math.min(lutSize - 1, meanDist2 >> 2);
        const w = neighbors[k + 1] * rangeLUT[lutIdx] * (na / 255);
        sumR += nr * w;
        sumG += ng * w;
        sumB += nb * w;
        sumW += w;
      }

      const invW = 1 / sumW;
      const fr = sumR * invW;
      const fg = sumG * invW;
      const fb = sumB * invW;
      out[ci] = Math.round(r0 + (fr - r0) * mix);
      out[ci + 1] = Math.round(g0 + (fg - g0) * mix);
      out[ci + 2] = Math.round(b0 + (fb - b0) * mix);
    }
  }
  return out;
}

// Keys Catmull-Rom (a = -0.5) 4-tap weights for exact 2x center-aligned phases:
// t = 0.25 (odd output coords) and t = 0.75 (even output coords).
const CR_25 = [-0.0703125, 0.8671875, 0.2265625, -0.0234375];
const CR_75 = [-0.0234375, 0.2265625, 0.8671875, -0.0703125];

function lumaAt(buf, idx) {
  return 0.2126 * buf[idx] + 0.7152 * buf[idx + 1] + 0.0722 * buf[idx + 2];
}

// High-quality zero-dependency 2x upscaler:
//   Step 1: Optional 3x3 edge-preserving bilateral denoise
//   Step 2: Separable Catmull-Rom bicubic (a = -0.5) blended with local
//           edge-directed diagonal interpolation + strict 2x2 anti-ringing clamp
//   Step 3: Edge-gated micro-sharpen clamped to the source 2x2 local extrema
//           (zero overshoot/ringing, zero drift on flat solid colors)
export function upscaleEdgeDirected2x(rgba, width, height, denoise = 25) {
  const w = Math.floor(Number(width));
  const h = Math.floor(Number(height));
  if (!rgba || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { data: new Uint8ClampedArray(0), width: 0, height: 0 };
  }

  const src =
    denoise > 0
      ? bilateralDenoise3x3(rgba, w, h, denoise)
      : rgba instanceof Uint8ClampedArray
        ? rgba
        : new Uint8ClampedArray(rgba);

  const outW = w * 2;
  const outH = h * 2;
  const maxX = w - 1;
  const maxY = h - 1;

  // Detect transparency so transparent PNG cutouts use premultiplied-alpha resampling
  // and never bleed hidden RGB colors from A=0 pixels into anti-aliased edges.
  let hasTransparency = false;
  for (let i = 3; i < src.length; i += 4) {
    if (src[i] < 255) {
      hasTransparency = true;
      break;
    }
  }

  // Pass 2A: Horizontal 4-tap Catmull-Rom -> intermediate Float32 buffer (outW * h * 4)
  // When transparent pixels exist, channels 0..2 store premultiplied RGB (C * A / 255).
  const horiz = new Float32Array(outW * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = y * w;
    const dstRow = y * outW;
    for (let ox = 0; ox < outW; ox++) {
      const odd = ox & 1;
      const ix = (ox >> 1) - (odd ? 0 : 1);
      const wt = odd ? CR_25 : CR_75;
      const x0 = ix - 1 < 0 ? 0 : ix - 1 > maxX ? maxX : ix - 1;
      const x1 = ix < 0 ? 0 : ix > maxX ? maxX : ix;
      const x2 = ix + 1 < 0 ? 0 : ix + 1 > maxX ? maxX : ix + 1;
      const x3 = ix + 2 < 0 ? 0 : ix + 2 > maxX ? maxX : ix + 2;

      const i0 = (srcRow + x0) * 4;
      const i1 = (srcRow + x1) * 4;
      const i2 = (srcRow + x2) * 4;
      const i3 = (srcRow + x3) * 4;
      const di = (dstRow + ox) * 4;

      const w0 = wt[0];
      const w1 = wt[1];
      const w2 = wt[2];
      const w3 = wt[3];

      if (hasTransparency) {
        const p0 = (src[i0 + 3] / 255) * w0;
        const p1 = (src[i1 + 3] / 255) * w1;
        const p2 = (src[i2 + 3] / 255) * w2;
        const p3 = (src[i3 + 3] / 255) * w3;
        horiz[di] = src[i0] * p0 + src[i1] * p1 + src[i2] * p2 + src[i3] * p3;
        horiz[di + 1] =
          src[i0 + 1] * p0 +
          src[i1 + 1] * p1 +
          src[i2 + 1] * p2 +
          src[i3 + 1] * p3;
        horiz[di + 2] =
          src[i0 + 2] * p0 +
          src[i1 + 2] * p1 +
          src[i2 + 2] * p2 +
          src[i3 + 2] * p3;
      } else {
        horiz[di] = src[i0] * w0 + src[i1] * w1 + src[i2] * w2 + src[i3] * w3;
        horiz[di + 1] =
          src[i0 + 1] * w0 +
          src[i1 + 1] * w1 +
          src[i2 + 1] * w2 +
          src[i3 + 1] * w3;
        horiz[di + 2] =
          src[i0 + 2] * w0 +
          src[i1 + 2] * w1 +
          src[i2 + 2] * w2 +
          src[i3 + 2] * w3;
      }
      horiz[di + 3] =
        src[i0 + 3] * w0 +
        src[i1 + 3] * w1 +
        src[i2 + 3] * w2 +
        src[i3 + 3] * w3;
    }
  }

  // Pass 2B: Vertical 4-tap Catmull-Rom + 2x2 Edge-Directed diagonal blend
  //          + Anti-Ringing clamping to local 2x2 [min, max]
  const stage2 = new Uint8ClampedArray(outW * outH * 4);
  for (let oy = 0; oy < outH; oy++) {
    const oddY = oy & 1;
    const iy = (oy >> 1) - (oddY ? 0 : 1);
    const fy = oddY ? 0.25 : 0.75;
    const wt = oddY ? CR_25 : CR_75;

    const y0 = iy - 1 < 0 ? 0 : iy - 1 > maxY ? maxY : iy - 1;
    const y1 = iy < 0 ? 0 : iy > maxY ? maxY : iy;
    const y2 = iy + 1 < 0 ? 0 : iy + 1 > maxY ? maxY : iy + 1;
    const y3 = iy + 2 < 0 ? 0 : iy + 2 > maxY ? maxY : iy + 2;

    const hRow0 = y0 * outW;
    const hRow1 = y1 * outW;
    const hRow2 = y2 * outW;
    const hRow3 = y3 * outW;
    const sRow1 = y1 * w;
    const sRow2 = y2 * w;
    const outRow = oy * outW;

    const w0 = wt[0];
    const w1 = wt[1];
    const w2 = wt[2];
    const w3 = wt[3];

    for (let ox = 0; ox < outW; ox++) {
      const oddX = ox & 1;
      const ix = (ox >> 1) - (oddX ? 0 : 1);
      const fx = oddX ? 0.25 : 0.75;
      const sx1 = ix < 0 ? 0 : ix > maxX ? maxX : ix;
      const sx2 = ix + 1 < 0 ? 0 : ix + 1 > maxX ? maxX : ix + 1;

      const p00 = (sRow1 + sx1) * 4;
      const p10 = (sRow1 + sx2) * 4;
      const p01 = (sRow2 + sx1) * 4;
      const p11 = (sRow2 + sx2) * 4;

      const hi0 = (hRow0 + ox) * 4;
      const hi1 = (hRow1 + ox) * 4;
      const hi2 = (hRow2 + ox) * 4;
      const hi3 = (hRow3 + ox) * 4;

      const a00 = src[p00 + 3];
      const a10 = src[p10 + 3];
      const a01 = src[p01 + 3];
      const a11 = src[p11 + 3];
      const aVal =
        horiz[hi0 + 3] * w0 +
        horiz[hi1 + 3] * w1 +
        horiz[hi2 + 3] * w2 +
        horiz[hi3 + 3] * w3;
      const aMin = Math.min(a00, a10, a01, a11);
      const aMax = Math.max(a00, a10, a01, a11);
      const outA = Math.round(clamp(aVal, aMin, aMax));
      const di = (outRow + ox) * 4;
      stage2[di + 3] = outA;

      if (hasTransparency && outA === 0) {
        stage2[di] = 0;
        stage2[di + 1] = 0;
        stage2[di + 2] = 0;
        continue;
      }

      const allOpaque = !hasTransparency || aMin === 255;
      const l00 = lumaAt(src, p00);
      const l10 = lumaAt(src, p10);
      const l01 = lumaAt(src, p01);
      const l11 = lumaAt(src, p11);
      const dMain = Math.abs(l00 - l11);
      const dAnti = Math.abs(l10 - l01);
      const diagEnergy = Math.max(dMain, dAnti);
      const diagAniso = Math.abs(dMain - dAnti) / (dMain + dAnti + 12);
      const edgeBlend = allOpaque
        ? clamp((diagEnergy - 12) / 36, 0, 1) *
          clamp((diagAniso - 0.25) / 0.5, 0, 1) *
          0.72
        : 0;
      const antiFlat = dAnti < dMain;
      const invAlpha = hasTransparency ? 255 / Math.max(1, aVal) : 1;

      for (let c = 0; c < 3; c++) {
        const c00 = src[p00 + c];
        const c10 = src[p10 + c];
        const c01 = src[p01 + c];
        const c11 = src[p11 + c];

        let val =
          horiz[hi0 + c] * w0 +
          horiz[hi1 + c] * w1 +
          horiz[hi2 + c] * w2 +
          horiz[hi3 + c] * w3;

        if (hasTransparency) {
          val *= invAlpha;
        }

        if (edgeBlend > 0) {
          let diagVal;
          if (antiFlat) {
            const mid = 0.5 * (c10 + c01);
            const u = fx + fy;
            diagVal =
              u < 1 ? c00 + (mid - c00) * u : mid + (c11 - mid) * (u - 1);
          } else {
            const mid = 0.5 * (c00 + c11);
            const v = fx - fy + 1;
            diagVal =
              v < 1 ? c01 + (mid - c01) * v : mid + (c10 - mid) * (v - 1);
          }
          val = val + (diagVal - val) * edgeBlend;
        }

        // Clamp strictly against visible (alpha > 0) 2x2 source pixels so A=0 RGB
        // can never widen the clamp range or pull edges toward white/black.
        let localMin = 255;
        let localMax = 0;
        if (allOpaque) {
          localMin = Math.min(c00, c10, c01, c11);
          localMax = Math.max(c00, c10, c01, c11);
        } else {
          if (a00 > 0) {
            if (c00 < localMin) localMin = c00;
            if (c00 > localMax) localMax = c00;
          }
          if (a10 > 0) {
            if (c10 < localMin) localMin = c10;
            if (c10 > localMax) localMax = c10;
          }
          if (a01 > 0) {
            if (c01 < localMin) localMin = c01;
            if (c01 > localMax) localMax = c01;
          }
          if (a11 > 0) {
            if (c11 < localMin) localMin = c11;
            if (c11 > localMax) localMax = c11;
          }
          if (localMin > localMax) {
            localMin = 0;
            localMax = 255;
          }
        }
        stage2[di + c] = Math.round(clamp(val, localMin, localMax));
      }
    }
  }

  // Pass 3: Light high-frequency micro-sharpen strictly clamped to each
  //         pixel's source 2x2 [min, max] so edges get crisper with zero ringing.
  const out = new Uint8ClampedArray(stage2);
  const sharpenAmount = 0.28;
  const maxOX = outW - 1;
  const maxOY = outH - 1;

  for (let oy = 0; oy < outH; oy++) {
    const oddY = oy & 1;
    const iy = (oy >> 1) - (oddY ? 0 : 1);
    const sy1 = iy < 0 ? 0 : iy > maxY ? maxY : iy;
    const sy2 = iy + 1 < 0 ? 0 : iy + 1 > maxY ? maxY : iy + 1;
    const sRow1 = sy1 * w;
    const sRow2 = sy2 * w;

    const oyM = oy > 0 ? oy - 1 : 0;
    const oyP = oy < maxOY ? oy + 1 : maxOY;
    const rowM = oyM * outW;
    const row0 = oy * outW;
    const rowP = oyP * outW;

    for (let ox = 0; ox < outW; ox++) {
      const di = (row0 + ox) * 4;
      if (stage2[di + 3] < 245) continue;

      const oddX = ox & 1;
      const ix = (ox >> 1) - (oddX ? 0 : 1);
      const sx1 = ix < 0 ? 0 : ix > maxX ? maxX : ix;
      const sx2 = ix + 1 < 0 ? 0 : ix + 1 > maxX ? maxX : ix + 1;

      const p00 = (sRow1 + sx1) * 4;
      const p10 = (sRow1 + sx2) * 4;
      const p01 = (sRow2 + sx1) * 4;
      const p11 = (sRow2 + sx2) * 4;

      const oxM = ox > 0 ? ox - 1 : 0;
      const oxP = ox < maxOX ? ox + 1 : maxOX;

      const iL = (row0 + oxM) * 4;
      const iR = (row0 + oxP) * 4;
      const iT = (rowM + ox) * 4;
      const iB = (rowP + ox) * 4;

      for (let c = 0; c < 3; c++) {
        const localMin = Math.min(
          src[p00 + c],
          src[p10 + c],
          src[p01 + c],
          src[p11 + c],
        );
        const localMax = Math.max(
          src[p00 + c],
          src[p10 + c],
          src[p01 + c],
          src[p11 + c],
        );
        if (localMax - localMin <= 14) continue;

        const center = stage2[di + c];
        const blur =
          0.5 * center +
          0.125 * (stage2[iL + c] + stage2[iR + c] + stage2[iT + c] + stage2[iB + c]);
        const detail = center - blur;
        if (Math.abs(detail) <= 3) continue;
        const sharpened = center + detail * sharpenAmount;
        out[di + c] = Math.round(clamp(sharpened, localMin, localMax));
      }
    }
  }

  return { data: out, width: outW, height: outH };
}

// ---------------------------------------------------------------------------
// 3. ONNX Worker lifecycle, Cache Storage persistence & onnx-pool integration
// ---------------------------------------------------------------------------

const MODEL_CACHE = "pic-upscale-models-v1";
const MODEL_WEIGHTS_KEY = "/__pic_upscale_model__.onnx";
const MODEL_META_KEY = "/__pic_upscale_model__.json";

let loadedModel = null; // { id, name, bytes, blob }
let storedMeta = null; // { id, name, bytes }
let currentDevice = null;
let currentModelScale = null;
let engine = null; // { worker, pending }
let jobCounter = 0;

// Bounded LRU cache keyed by (cacheKeyObject -> Map<sig, Promise<HTMLCanvasElement>>)
let resultCache = new WeakMap();
const lruOrder = []; // [{ keyRef, map, sig, canvas }]

function evictCanvasLru() {
  while (lruOrder.length > MAX_CACHED_CANVASES) {
    const oldest = lruOrder.shift();
    if (!oldest) break;
    oldest.map.delete(oldest.sig);
    if (oldest.canvas) {
      try {
        oldest.canvas.width = 0;
      } catch {
        // Ignore non-DOM mocks
      }
    }
  }
}

export function clearUpscaleCache() {
  for (const entry of lruOrder) {
    if (entry.canvas) {
      try {
        entry.canvas.width = 0;
      } catch {
        // Ignore
      }
    }
  }
  lruOrder.length = 0;
  resultCache = new WeakMap();
}

async function releaseUpscaleWorker() {
  if (!engine) return;
  const active = engine;
  engine = null;
  for (const job of active.pending.values()) {
    job.reject(new Error("超分推理已释放"));
  }
  active.pending.clear();
  try {
    active.worker.terminate();
  } catch {
    // Best-effort worker teardown.
  }
}

modelManager.register("upscale", {
  release: releaseUpscaleWorker,
});

function ensureWorker() {
  if (engine) return engine;
  const worker = new Worker(new URL("./upscale.worker.js", import.meta.url), {
    type: "module",
  });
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
    if (engine?.worker === worker) engine = null;
    for (const job of pending.values()) {
      job.reject(new Error("无法加载 ONNX 超分引擎"));
    }
    pending.clear();
  };
  engine = { worker, pending };
  return engine;
}

function submitWorker(payload, transfers = []) {
  const { worker, pending } = ensureWorker();
  return new Promise((resolve, reject) => {
    const id = ++jobCounter;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload }, transfers);
  });
}

async function openModelCache() {
  if (!globalThis.caches) return null;
  return caches.open(MODEL_CACHE);
}

export async function storedUpscaleModel() {
  if (loadedModel) {
    return {
      id: loadedModel.id,
      name: loadedModel.name,
      bytes: loadedModel.bytes,
      device: currentDevice,
      modelScale: currentModelScale,
    };
  }
  try {
    const cache = await openModelCache();
    if (!cache) return null;
    const metaRes = await cache.match(MODEL_META_KEY);
    const weightsRes = await cache.match(MODEL_WEIGHTS_KEY);
    if (!metaRes || !weightsRes) {
      storedMeta = null;
      return null;
    }
    const meta = await metaRes.json();
    if (!meta?.name || !Number.isFinite(meta.bytes)) return null;
    storedMeta = {
      id: String(meta.id || `${meta.name}:${meta.bytes}`),
      name: String(meta.name),
      bytes: Number(meta.bytes),
    };
    return {
      ...storedMeta,
      device: currentDevice,
      modelScale: currentModelScale,
    };
  } catch {
    return null;
  }
}

export function hasUpscaleModel() {
  return Boolean(loadedModel || storedMeta);
}

export function lastUpscaleDevice() {
  return currentDevice;
}

export function lastUpscaleModelScale() {
  return currentModelScale;
}

export async function loadUpscaleModel(file) {
  if (!file || !/\.onnx$/i.test(file.name || "")) {
    throw new Error("请选择 .onnx 格式的超分模型文件（支持 2× / 3× / 4× 模型）");
  }
  if (!file.size || file.size < 1024) {
    throw new Error("模型文件为空或过小，请检查文件完整性");
  }
  const bytes = await file.arrayBuffer();
  const header = new Uint8Array(bytes, 0, Math.min(64, bytes.byteLength));
  if (!isValidOnnxHeader(header)) {
    throw new Error("模型文件已损坏或不是有效的 ONNX 格式");
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const id = `${file.name}:${file.size}:${Date.now()}`;

  // Validate session creation in worker before persisting
  await modelManager.acquire("upscale");
  try {
    const res = await submitWorker({ type: "init", modelId: id, weights: blob });
    if (res.device) currentDevice = res.device;
  } catch (err) {
    await modelManager.release("upscale");
    throw new Error("ONNX 超分模型加载失败：" + (err?.message || err));
  }

  currentModelScale = null;
  loadedModel = { id, name: file.name, bytes: file.size, blob };
  storedMeta = { id, name: file.name, bytes: file.size };
  clearUpscaleCache();

  let warning = "";
  try {
    const cache = await openModelCache();
    if (cache) {
      await cache.put(MODEL_WEIGHTS_KEY, new Response(blob));
      await cache.put(
        MODEL_META_KEY,
        new Response(JSON.stringify(storedMeta), {
          headers: { "content-type": "application/json" },
        }),
      );
    }
  } catch {
    warning = "模型可用，但浏览器未能持久化缓存，刷新后需重新载入";
  }

  return {
    name: loadedModel.name,
    bytes: loadedModel.bytes,
    device: currentDevice,
    modelScale: currentModelScale,
    warning,
  };
}

export async function clearUpscaleModel() {
  loadedModel = null;
  storedMeta = null;
  currentDevice = null;
  currentModelScale = null;
  clearUpscaleCache();
  await modelManager.release("upscale");
  try {
    if (globalThis.caches) await caches.delete(MODEL_CACHE);
  } catch {
    // Ignore storage delete errors
  }
}

async function resolveLoadedWeights() {
  if (loadedModel) return loadedModel;
  try {
    const cache = await openModelCache();
    if (!cache) return null;
    const [metaRes, weightsRes] = await Promise.all([
      cache.match(MODEL_META_KEY),
      cache.match(MODEL_WEIGHTS_KEY),
    ]);
    if (!metaRes || !weightsRes) return null;
    const meta = await metaRes.json();
    const blob = await weightsRes.blob();
    if (!blob?.size || !meta?.name) return null;
    loadedModel = {
      id: String(meta.id || `${meta.name}:${blob.size}`),
      name: String(meta.name),
      bytes: blob.size,
      blob,
    };
    storedMeta = {
      id: loadedModel.id,
      name: loadedModel.name,
      bytes: loadedModel.bytes,
    };
    return loadedModel;
  } catch {
    return null;
  }
}

function extractTileRgba(srcRgba, srcW, tile) {
  const { sx, sy, sw, sh } = tile;
  const buf = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) {
    const srcOff = ((sy + y) * srcW + sx) * 4;
    const dstOff = y * sw * 4;
    buf.set(srcRgba.subarray(srcOff, srcOff + sw * 4), dstOff);
  }
  return buf;
}

async function runOnnxTiled2x(rgba, width, height, denoise, model) {
  const pre =
    denoise > 0 ? bilateralDenoise3x3(rgba, width, height, denoise) : rgba;
  const scale = 2;
  const outW = width * scale;
  const outH = height * scale;
  const tiles = planTiles(width, height, DEFAULT_TILE_SIZE, DEFAULT_TILE_OVERLAP);
  const accum = new Float32Array(outW * outH * 4);

  await modelManager.acquire("upscale");
  for (const tile of tiles) {
    const tileIn = extractTileRgba(pre, width, tile);
    const reply = await submitWorker(
      {
        type: "tile",
        rgba: tileIn,
        width: tile.sw,
        height: tile.sh,
        scale,
        modelId: model.id,
        weights: model.blob,
      },
      [tileIn.buffer],
    );
    if (reply.device) currentDevice = reply.device;
    if (reply.modelScale) currentModelScale = reply.modelScale;
    blendTileToOutput(accum, outW, outH, reply.rgba, tile, scale);
  }

  const outRgba = new Uint8ClampedArray(outW * outH * 4);
  for (let i = 0; i < outRgba.length; i++) {
    outRgba[i] = Math.round(clamp(accum[i], 0, 255));
  }
  return { data: outRgba, width: outW, height: outH };
}

// ---------------------------------------------------------------------------
// 4. Unified async entry: upscaleSource(source, targetSize, settings, cacheKey)
// ---------------------------------------------------------------------------

function createCanvasElement(w, h) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function readSourceRgba(source, targetW, targetH) {
  const c = createCanvasElement(targetW, targetH);
  try {
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, targetW, targetH);
    return ctx.getImageData(0, 0, targetW, targetH).data;
  } finally {
    c.width = 0;
  }
}

function rgbaToCanvas(data, width, height, capMaxEdge = UPSCALE_MAX_EDGE) {
  const full = createCanvasElement(width, height);
  const ctx = full.getContext("2d");
  ctx.putImageData(new ImageData(data, width, height), 0, 0);

  const maxEdge = Math.max(width, height);
  if (maxEdge <= capMaxEdge) return full;

  const k = capMaxEdge / maxEdge;
  const dw = Math.max(1, Math.round(width * k));
  const dh = Math.max(1, Math.round(height * k));
  const capped = createCanvasElement(dw, dh);
  const cctx = capped.getContext("2d");
  cctx.imageSmoothingEnabled = true;
  cctx.imageSmoothingQuality = "high";
  cctx.drawImage(full, 0, 0, dw, dh);
  full.width = 0;
  return capped;
}

export async function upscaleSource(
  source,
  targetSize,
  settings,
  cacheKey = source,
) {
  if (!source) return source;
  const srcW = source.naturalWidth || source.width;
  const srcH = source.naturalHeight || source.height;
  const cfg = normalizeUpscale(settings);
  if (!shouldUpscale(srcW, srcH, targetSize, cfg.mode)) return source;

  const useBridge = hasBridgeCapability("upscale");
  const model = useBridge ? null : await resolveLoadedWeights();
  const keyObj =
    cacheKey && (typeof cacheKey === "object" || typeof cacheKey === "function")
      ? cacheKey
      : source;
  const sig = `${srcW}x${srcH}|d${cfg.denoise}|s${cfg.scale}|${useBridge ? "cuda-sr" : model ? model.id : "edge2x"}`;

  let bySig = resultCache.get(keyObj);
  if (bySig?.has(sig)) {
    const idx = lruOrder.findIndex((e) => e.map === bySig && e.sig === sig);
    if (idx >= 0) {
      const [hit] = lruOrder.splice(idx, 1);
      lruOrder.push(hit);
    }
    return bySig.get(sig);
  }

  const task = (async () => {
    const maxEdge = Math.max(srcW, srcH);
    // Keep intermediate 2x allocation memory-safe while capping final output <= 2400px.
    const preScale =
      maxEdge > 1600 ? Math.floor(UPSCALE_MAX_EDGE / 2) / maxEdge : 1;
    const workW = Math.max(1, Math.round(srcW * preScale));
    const workH = Math.max(1, Math.round(srcH * preScale));
    const srcRgba = readSourceRgba(source, workW, workH);

    let result = null;
    if (useBridge) {
      const bridge = await invokeBridgeTask("upscale", {
        width: workW,
        height: workH,
        targetScale: 2,
        rgbaBase64: bytesToBase64(srcRgba),
      });
      if (bridge && bridge.rgba.length === bridge.width * bridge.height * 4) {
        currentDevice = bridge.provider?.includes("CUDA") ? "cuda" : "sidecar";
        currentModelScale = 4;
        result = { data: bridge.rgba, width: bridge.width, height: bridge.height };
      }
    }
    if (!result) {
      const localModel = model || (await resolveLoadedWeights());
      if (localModel) {
        try {
          result = await runOnnxTiled2x(
            srcRgba,
            workW,
            workH,
            cfg.denoise,
            localModel,
          );
        } catch (err) {
          console.warn("ONNX 超分推理失败，已回退到内置边缘定向 2× 超分", err);
        }
      }
    }
    if (!result) {
      result = upscaleEdgeDirected2x(srcRgba, workW, workH, cfg.denoise);
    }
    return rgbaToCanvas(result.data, result.width, result.height, UPSCALE_MAX_EDGE);
  })();

  if (!bySig) {
    bySig = new Map();
    resultCache.set(keyObj, bySig);
  }
  bySig.set(sig, task);

  try {
    const canvas = await task;
    // Only register in LRU if cache wasn't cleared while awaiting
    if (resultCache.get(keyObj)?.get(sig) === task) {
      lruOrder.push({ map: bySig, sig, canvas });
      evictCanvasLru();
    } else {
      canvas.width = 0;
    }
    return canvas;
  } catch (err) {
    if (bySig.get(sig) === task) bySig.delete(sig);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 5. Compact collapsible UI component: setupUpscale(container, refresh)
// ---------------------------------------------------------------------------

function formatMiB(bytes) {
  const mb = bytes / 1048576;
  return mb >= 10 ? Math.round(mb) + " MiB" : mb.toFixed(1) + " MiB";
}

export function setupUpscale(container, refresh) {
  container.innerHTML = `<details class="panel-group upscale-panel">
    <summary>AI 2× 超分 <small></small></summary>
    <div class="panel-body upscale-body">
      <label>模式<select data-upscale="mode">
        <option value="off">关闭</option>
        <option value="auto">低清图自动 2×</option>
        <option value="on">始终 2× 超分</option>
      </select></label>
      <div class="upscale-fields" hidden>
        <label class="slider-row"><span>去噪</span><input type="range" aria-label="去噪强度" data-upscale="denoise" min="0" max="100" step="1"><output></output></label>
        <details class="subtle-more upscale-model">
          <summary>手动导入 Web 超分模型</summary>
          <div class="subtle-more-body">
            <div class="upscale-model-actions">
              <button type="button" data-upscale-load>导入 .onnx</button>
              <button type="button" data-upscale-clear hidden>移除</button>
            </div>
            <input type="file" accept=".onnx" hidden data-upscale-file aria-label="载入本地超分 ONNX 模型">
            <small data-upscale-status role="status"></small>
          </div>
        </details>
      </div>
    </div>
  </details>`;

  const details = container.querySelector("details");
  const badge = container.querySelector("summary small");
  const fields = container.querySelector(".upscale-fields");
  const modeEl = container.querySelector('[data-upscale="mode"]');
  const denoiseEl = container.querySelector('[data-upscale="denoise"]');
  const loadBtn = container.querySelector("[data-upscale-load]");
  const clearBtn = container.querySelector("[data-upscale-clear]");
  const fileEl = container.querySelector("[data-upscale-file]");
  const statusEl = container.querySelector("[data-upscale-status]");

  let modelInfo = null;
  let customMessage = "";

  function sync() {
    const mode = modeEl.value;
    const active = mode !== "off";
    fields.hidden = !active;
    denoiseEl.nextElementSibling.value = denoiseEl.value + "%";
    const engineSuffix = hasBridgeCapability("upscale")
      ? " · 3090"
      : modelInfo
        ? " · ONNX"
        : "";
    badge.textContent =
      mode === "auto"
        ? "自动 2×" + engineSuffix
        : mode === "on"
          ? "始终 2×" + engineSuffix
          : "未启用";
    clearBtn.hidden = !modelInfo;
    const deviceText = modelInfo?.device
      ? modelInfo.device === "webgpu"
        ? "WebGPU"
        : "WASM"
      : "";
    const scaleHint =
      (modelInfo?.modelScale || currentModelScale) === 4
        ? "4×→2× 超采样"
        : (modelInfo?.modelScale || currentModelScale) === 3
          ? "3×→2× 重采样"
          : "";
    statusEl.textContent =
      [
        customMessage,
        modelInfo
          ? `已载入 ${modelInfo.name}（${formatMiB(modelInfo.bytes)}）`
          : "当前引擎：内置边缘定向 2× 超分（推荐载入可商用 4× SPAN / realesr-general-x4v3 / RealESRGAN-x2plus / Swin2SR .onnx，4× 自动超采样至 2×）",
        scaleHint,
        deviceText ? "推理：" + deviceText : "",
      ]
        .filter(Boolean)
        .join(" · ");
  }

  function get() {
    return normalizeUpscale({
      mode: modeEl.value,
      denoise: denoiseEl.valueAsNumber,
      scale: 2,
    });
  }

  function set(value) {
    const data = normalizeUpscale(value);
    modeEl.value = data.mode;
    denoiseEl.value = String(data.denoise);
    if (data.mode !== "off") details.open = true;
    sync();
  }

  modeEl.oninput = () => {
    customMessage = "";
    sync();
    refresh();
  };
  denoiseEl.oninput = () => {
    sync();
    refresh();
  };

  loadBtn.onclick = () => fileEl.click();
  fileEl.onchange = async () => {
    const [file] = fileEl.files || [];
    fileEl.value = "";
    if (!file) return;
    loadBtn.disabled = true;
    clearBtn.disabled = true;
    customMessage = "正在校验并加载 ONNX 超分模型…";
    sync();
    try {
      const info = await loadUpscaleModel(file);
      modelInfo = info;
      customMessage = info.warning || "校验通过";
      sync();
      refresh();
    } catch (err) {
      customMessage = err?.message || "载入失败";
      sync();
    } finally {
      loadBtn.disabled = false;
      clearBtn.disabled = false;
    }
  };

  clearBtn.onclick = async () => {
    loadBtn.disabled = true;
    clearBtn.disabled = true;
    try {
      await clearUpscaleModel();
      modelInfo = null;
      customMessage = "已移除 ONNX 模型";
      sync();
      refresh();
    } finally {
      loadBtn.disabled = false;
      clearBtn.disabled = false;
    }
  };

  async function refreshModels() {
    const info = await storedUpscaleModel();
    modelInfo = info || null;
    customMessage = "";
    sync();
  }

  refreshModels();

  set();
  return { get, set, refreshModels };
}
