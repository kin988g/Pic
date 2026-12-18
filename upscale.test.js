import test from "node:test";
import assert from "node:assert/strict";
import {
  UPSCALE_MAX_EDGE,
  normalizeUpscale,
  shouldUpscale,
  planTiles,
  blendTileToOutput,
  bilateralDenoise3x3,
  upscaleEdgeDirected2x,
  upscaleSignature,
  upscaleSource,
  clearUpscaleCache,
} from "./upscale.js";
import { modelManager } from "./onnx-pool.js";
import { decodeUpscaleTensor, rgbaToPaddedNCHW } from "./upscale-codec.js";

function bilinear2xReference(rgba, w, h) {
  const outW = w * 2;
  const outH = h * 2;
  const out = new Uint8ClampedArray(outW * outH * 4);
  for (let oy = 0; oy < outH; oy++) {
    const sy = (oy + 0.5) * 0.5 - 0.5;
    const y0 = Math.max(0, Math.min(h - 1, Math.floor(sy)));
    const y1 = Math.min(h - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let ox = 0; ox < outW; ox++) {
      const sx = (ox + 0.5) * 0.5 - 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(sx)));
      const x1 = Math.min(w - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const di = (oy * outW + ox) * 4;
      for (let c = 0; c < 4; c++) {
        const v00 = rgba[(y0 * w + x0) * 4 + c];
        const v10 = rgba[(y0 * w + x1) * 4 + c];
        const v01 = rgba[(y1 * w + x0) * 4 + c];
        const v11 = rgba[(y1 * w + x1) * 4 + c];
        const top = v00 + (v10 - v00) * fx;
        const bot = v01 + (v11 - v01) * fx;
        out[di + c] = Math.round(top + (bot - top) * fy);
      }
    }
  }
  return out;
}

test("normalizeUpscale applies backward-compatible defaults and sanitizes bounds", () => {
  assert.deepEqual(normalizeUpscale(), { mode: "off", denoise: 25, scale: 2 });
  assert.deepEqual(normalizeUpscale(null), {
    mode: "off",
    denoise: 25,
    scale: 2,
  });
  assert.deepEqual(
    normalizeUpscale({ mode: "bogus", denoise: -10, scale: 4 }),
    { mode: "off", denoise: 0, scale: 2 },
  );
  assert.deepEqual(
    normalizeUpscale({ mode: "auto", denoise: 150, scale: 8 }),
    { mode: "auto", denoise: 100, scale: 2 },
  );
  assert.deepEqual(
    normalizeUpscale({ mode: "on", denoise: 0, scale: 1 }),
    { mode: "on", denoise: 0, scale: 2 },
  );
  assert.deepEqual(
    normalizeUpscale({ mode: "auto", denoise: NaN }),
    { mode: "auto", denoise: 25, scale: 2 },
  );
  assert.ok(upscaleSignature({ mode: "auto", denoise: 30 }, 1600).includes("auto"));
});

test("shouldUpscale enforces auto 0.85 threshold, on/off modes, and 2400px memory guard", () => {
  // Low-res 700px -> 1024px / 1600px triggers in auto mode
  assert.equal(shouldUpscale(700, 700, 1024, "auto"), true);
  assert.equal(shouldUpscale(700, 500, 1600, "auto"), true);
  assert.equal(shouldUpscale(800, 600, 1024, "auto"), true); // 800 < 870.4

  // High-res 1500px -> 1024px does NOT trigger in auto mode
  assert.equal(shouldUpscale(1500, 1200, 1024, "auto"), false);
  // 1500px -> 2000px triggers (1500 < 1700)
  assert.equal(shouldUpscale(1500, 1200, 2000, "auto"), true);
  // 900px -> 1024px does NOT trigger (900 >= 870.4)
  assert.equal(shouldUpscale(900, 900, 1024, "auto"), false);

  // Off mode always false
  assert.equal(shouldUpscale(500, 500, 1600, "off"), false);
  assert.equal(shouldUpscale(500, 500, 1600, { mode: "off" }), false);

  // On mode always true below UPSCALE_MAX_EDGE, false at/above UPSCALE_MAX_EDGE
  assert.equal(shouldUpscale(1500, 1200, 1024, "on"), true);
  assert.equal(shouldUpscale(UPSCALE_MAX_EDGE, 1200, 2000, "on"), false);
  assert.equal(shouldUpscale(3000, 2000, 2000, "auto"), false);

  // Invalid dimensions
  assert.equal(shouldUpscale(0, 500, 1024, "on"), false);
  assert.equal(shouldUpscale(500, -1, 1024, "auto"), false);
  assert.equal(shouldUpscale(500, 500, 0, "auto"), false);
});

test("planTiles covers single-tile and multi-tile canvases with 16px overlap and zero out-of-bounds", () => {
  // Single tile
  const single = planTiles(200, 180, 256, 16);
  assert.deepEqual(single, [
    { sx: 0, sy: 0, sw: 200, sh: 180, padL: 0, padT: 0, padR: 0, padB: 0 },
  ]);

  // Multi-tile with non-divisible edge dimensions (including narrow tail 257)
  for (const [w, h] of [
    [512, 512],
    [600, 520],
    [257, 257],
    [750, 300],
  ]) {
    const tiles = planTiles(w, h, 256, 16);
    assert.ok(tiles.length > 1, `expected multiple tiles for ${w}x${h}`);
    const hits = new Uint8Array(w * h);

    for (const t of tiles) {
      assert.ok(t.sx >= 0 && t.sy >= 0, "tile origin must be non-negative");
      assert.ok(t.sw > 0 && t.sh > 0, "tile dimensions must be positive");
      assert.ok(t.sx + t.sw <= w, "tile must not exceed width");
      assert.ok(t.sy + t.sh <= h, "tile must not exceed height");
      assert.ok(t.sw > t.padL + t.padR, "tile width must exceed horizontal pads");
      assert.ok(t.sh > t.padT + t.padB, "tile height must exceed vertical pads");
      assert.equal(t.padL, t.sx > 0 ? 16 : 0);
      assert.equal(t.padT, t.sy > 0 ? 16 : 0);
      assert.equal(t.padR, t.sx + t.sw < w ? 16 : 0);
      assert.equal(t.padB, t.sy + t.sh < h ? 16 : 0);

      for (let y = t.sy; y < t.sy + t.sh; y++) {
        for (let x = t.sx; x < t.sx + t.sw; x++) {
          hits[y * w + x]++;
        }
      }
    }

    for (let i = 0; i < hits.length; i++) {
      assert.ok(hits[i] >= 1, `pixel ${i} must be covered by at least one tile`);
    }
    assert.ok(
      hits.some((c) => c >= 2),
      "expected overlapping seams covered by multiple tiles",
    );
  }
});

test("upscaleEdgeDirected2x outputs exact 2w x 2h with zero drift on solid colors", () => {
  const w = 13;
  const h = 11;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 73;
    rgba[i * 4 + 1] = 148;
    rgba[i * 4 + 2] = 211;
    rgba[i * 4 + 3] = 255;
  }

  for (const denoise of [0, 25, 100]) {
    const res = upscaleEdgeDirected2x(rgba, w, h, denoise);
    assert.equal(res.width, w * 2);
    assert.equal(res.height, h * 2);
    assert.equal(res.data.length, w * 2 * h * 2 * 4);
    for (let i = 0; i < res.width * res.height; i++) {
      assert.equal(res.data[i * 4], 73);
      assert.equal(res.data[i * 4 + 1], 148);
      assert.equal(res.data[i * 4 + 2], 211);
      assert.equal(res.data[i * 4 + 3], 255);
    }
  }
});

test("upscaleEdgeDirected2x renders sharper diagonal step edge than bilinear with zero ringing overshoot", () => {
  const w = 24;
  const h = 24;
  const low = 20;
  const high = 240;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x + y >= w ? high : low;
      const i = (y * w + x) * 4;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 255;
    }
  }

  const out = upscaleEdgeDirected2x(rgba, w, h, 0);
  const bilin = bilinear2xReference(rgba, w, h);

  assert.equal(out.width, w * 2);
  assert.equal(out.height, h * 2);

  // Strict anti-ringing check: every pixel must remain strictly within [low, high] and [0, 255]
  for (let i = 0; i < out.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const v = out.data[i + c];
      assert.ok(
        v >= low && v <= high,
        `ringing overshoot detected at pixel ${i / 4}: ${v} outside [${low}, ${high}]`,
      );
    }
    assert.equal(out.data[i + 3], 255);
  }

  // Measure diagonal edge sharpness inside the interior:
  // 1) Fewer blurred intermediate pixels (between 35 and 225)
  // 2) Higher mean squared gradient energy along the diagonal transition
  const outW = out.width;
  const outH = out.height;
  let edgeMidCount = 0;
  let bilinMidCount = 0;
  let edgeGradSq = 0;
  let bilinGradSq = 0;

  for (let y = 4; y < outH - 4; y++) {
    for (let x = 4; x < outW - 4; x++) {
      const i = (y * outW + x) * 4;
      const ev = out.data[i];
      const bv = bilin[i];
      if (ev > low + 15 && ev < high - 15) edgeMidCount++;
      if (bv > low + 15 && bv < high - 15) bilinMidCount++;

      const edx = out.data[i + 4] - ev;
      const edy = out.data[i + outW * 4] - ev;
      edgeGradSq += edx * edx + edy * edy;

      const bdx = bilin[i + 4] - bv;
      const bdy = bilin[i + outW * 4] - bv;
      bilinGradSq += bdx * bdx + bdy * bdy;
    }
  }

  assert.ok(
    edgeMidCount < bilinMidCount,
    `expected narrower edge transition than bilinear (edge=${edgeMidCount}, bilinear=${bilinMidCount})`,
  );
  assert.ok(
    edgeGradSq > bilinGradSq * 1.15,
    `expected steeper edge gradient energy than bilinear (edge=${edgeGradSq}, bilinear=${bilinGradSq})`,
  );
});

test("bilateral denoise reduces high-frequency checkerboard micro-noise variance while preserving hard edges", () => {
  const w = 24;
  const h = 24;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      // Left half: flat grey 128 + +-10 checkerboard noise
      // Right half: hard step edge to 235 (clean)
      const v = x < 14 ? 128 + ((x + y) % 2 === 0 ? 10 : -10) : 235;
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 255;
    }
  }

  const denoised = bilateralDenoise3x3(rgba, w, h, 60);
  const upNoDenoise = upscaleEdgeDirected2x(rgba, w, h, 0);
  const upWithDenoise = upscaleEdgeDirected2x(rgba, w, h, 60);

  function regionVariance(buf, bw, x0, x1, y0, y1) {
    let sum = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        sum += buf[(y * bw + x) * 4];
        count++;
      }
    }
    const mean = sum / count;
    let vSum = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const diff = buf[(y * bw + x) * 4] - mean;
        vSum += diff * diff;
      }
    }
    return vSum / count;
  }

  const rawVar = regionVariance(rgba, w, 2, 11, 2, 22);
  const denVar = regionVariance(denoised, w, 2, 11, 2, 22);
  assert.ok(
    denVar < rawVar * 0.4,
    `expected bilateral denoise to sharply cut checkerboard variance (raw=${rawVar.toFixed(1)}, denoised=${denVar.toFixed(1)})`,
  );

  const upRawVar = regionVariance(upNoDenoise.data, w * 2, 4, 22, 4, 44);
  const upDenVar = regionVariance(upWithDenoise.data, w * 2, 4, 22, 4, 44);
  assert.ok(
    upDenVar < upRawVar * 0.45,
    `expected upscaled noise variance to drop with denoise=60 (noDenoise=${upRawVar.toFixed(1)}, withDenoise=${upDenVar.toFixed(1)})`,
  );

  // Hard edge at x=13 -> x=14 must stay sharp after denoise
  const leftOfEdge = denoised[(12 * w + 13) * 4];
  const rightOfEdge = denoised[(12 * w + 14) * 4];
  assert.ok(
    rightOfEdge - leftOfEdge > 90,
    `expected hard step edge preserved after denoise (left=${leftOfEdge}, right=${rightOfEdge})`,
  );
});

test("blendTileToOutput blends overlapping tiles seamlessly without seams across 4-way corners", () => {
  const srcW = 60;
  const srcH = 50;
  const scale = 2;
  const dstW = srcW * scale;
  const dstH = srcH * scale;
  const tiles = planTiles(srcW, srcH, 32, 8);
  assert.equal(
    tiles.length,
    6,
    "expected 3x2 grid with multiple 4-way overlap corners",
  );

  // 1) Exact smooth gradient reconstruction using Float32 accumulator
  const gt = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const i = (y * dstW + x) * 4;
      gt[i] = Math.round((x / (dstW - 1)) * 220 + 15);
      gt[i + 1] = Math.round((y / (dstH - 1)) * 200 + 25);
      gt[i + 2] = Math.round(((x + y) / (dstW + dstH - 2)) * 180 + 40);
      gt[i + 3] = 255;
    }
  }

  const accumFloat = new Float32Array(dstW * dstH * 4);
  const accumUint8 = new Uint8ClampedArray(dstW * dstH * 4);

  for (const t of tiles) {
    const tw = t.sw * scale;
    const th = t.sh * scale;
    const tileRgba = new Uint8ClampedArray(tw * th * 4);
    for (let ly = 0; ly < th; ly++) {
      for (let lx = 0; lx < tw; lx++) {
        const gx = t.sx * scale + lx;
        const gy = t.sy * scale + ly;
        const si = (gy * dstW + gx) * 4;
        const di = (ly * tw + lx) * 4;
        tileRgba[di] = gt[si];
        tileRgba[di + 1] = gt[si + 1];
        tileRgba[di + 2] = gt[si + 2];
        tileRgba[di + 3] = gt[si + 3];
      }
    }
    blendTileToOutput(accumFloat, dstW, dstH, tileRgba, t, scale);
    blendTileToOutput(accumUint8, dstW, dstH, tileRgba, t, scale);
  }

  for (let i = 0; i < gt.length; i++) {
    assert.equal(
      Math.round(accumFloat[i]),
      gt[i],
      `float blend mismatch at byte ${i}: got ${accumFloat[i]}, expected ${gt[i]}`,
    );
    assert.ok(
      Math.abs(accumUint8[i] - gt[i]) <= 2,
      `uint8 blend drift too large at byte ${i}: got ${accumUint8[i]}, expected ${gt[i]}`,
    );
  }

  // 2) Seam feathering test: two horizontal tiles with a +32 brightness offset
  //    must transition monotonically across the overlap band without a step jump.
  const seamW = 48;
  const seamH = 8;
  const seamTiles = planTiles(seamW, seamH, 32, 8);
  assert.equal(seamTiles.length, 2);
  const seamOut = new Float32Array(seamW * 2 * seamH * 2 * 4);
  seamTiles.forEach((t, idx) => {
    const val = idx === 0 ? 100 : 132;
    const buf = new Uint8ClampedArray(t.sw * 2 * t.sh * 2 * 4);
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = buf[i + 1] = buf[i + 2] = val;
      buf[i + 3] = 255;
    }
    blendTileToOutput(seamOut, seamW * 2, seamH * 2, buf, t, 2);
  });

  // Overlap band in output X is [24*2, 32*2) = [48, 64)
  let maxStep = 0;
  for (let x = 47; x < 64; x++) {
    const cur = seamOut[(4 * (seamW * 2) + x) * 4];
    const next = seamOut[(4 * (seamW * 2) + x + 1) * 4];
    assert.ok(
      next >= cur - 1e-4,
      `expected monotonic feather transition at x=${x}: ${cur} -> ${next}`,
    );
    maxStep = Math.max(maxStep, next - cur);
  }
  assert.ok(
    maxStep <= 3,
    `expected smooth seam with max per-pixel step <= 3, got ${maxStep}`,
  );
});

test("upscale module registers with shared onnx-pool modelManager", async () => {
  await modelManager.acquire("upscale");
  assert.equal(modelManager.isLoaded("upscale"), true);
  await modelManager.release("upscale");
  assert.equal(modelManager.isLoaded("upscale"), false);
});

test("upscaleSource caches results by (file, settings) and caps output max edge <= 2400px", async () => {
  const prevDoc = globalThis.document;
  const prevImageData = globalThis.ImageData;
  let drawCalls = 0;

  globalThis.ImageData = class MockImageData {
    constructor(data, width, height) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  };
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "canvas");
      const canvas = {
        width: 0,
        height: 0,
        _data: null,
        getContext() {
          return {
            imageSmoothingEnabled: true,
            imageSmoothingQuality: "high",
            drawImage(src, _x, _y, w, h) {
              drawCalls++;
              canvas._data = new Uint8ClampedArray(w * h * 4);
              canvas._data.fill(180);
            },
            getImageData(_x, _y, w, h) {
              return {
                data: canvas._data || new Uint8ClampedArray(w * h * 4),
                width: w,
                height: h,
              };
            },
            putImageData(imgData) {
              canvas._data = imgData.data;
            },
          };
        },
      };
      return canvas;
    },
  };

  try {
    clearUpscaleCache();
    const fakeFile = { name: "small.jpg" };
    const smallSrc = { width: 16, height: 12 };

    // Bypass when mode=off
    const offRes = await upscaleSource(
      smallSrc,
      1024,
      { mode: "off", denoise: 25 },
      fakeFile,
    );
    assert.equal(offRes, smallSrc);
    assert.equal(drawCalls, 0);

    // First auto upscale computes once
    const first = await upscaleSource(
      smallSrc,
      1024,
      { mode: "auto", denoise: 20 },
      fakeFile,
    );
    assert.equal(first.width, 32);
    assert.equal(first.height, 24);
    const afterFirstDraws = drawCalls;
    assert.ok(afterFirstDraws >= 1);

    // Second call (e.g., Amazon 1600 export) hits WeakMap cache with zero recomputation
    const second = await upscaleSource(
      smallSrc,
      1600,
      { mode: "auto", denoise: 20 },
      fakeFile,
    );
    assert.equal(second, first);
    assert.equal(drawCalls, afterFirstDraws);

    // 1400x700 with mode="on" caps output long edge strictly to 2400px (2400x1200)
    const midSrc = { width: 1400, height: 700 };
    const capped = await upscaleSource(
      midSrc,
      1600,
      { mode: "on", denoise: 0 },
      { name: "mid.jpg" },
    );
    assert.equal(capped.width, UPSCALE_MAX_EDGE);
    assert.equal(capped.height, 1200);
    assert.ok(Math.max(capped.width, capped.height) <= UPSCALE_MAX_EDGE);
  } finally {
    clearUpscaleCache();
    globalThis.document = prevDoc;
    globalThis.ImageData = prevImageData;
  }
});

test("upscaleEdgeDirected2x uses premultiplied alpha so transparent PNG edges never bleed white or black halos", () => {
  const w = 16;
  const h = 16;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (x >= 8) {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 30;
        rgba[i + 3] = 255;
      } else {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 255;
        rgba[i + 3] = 0;
      }
    }
  }
  const up = upscaleEdgeDirected2x(rgba, w, h, 25);
  for (let x = 0; x < up.width; x++) {
    const i = (16 * up.width + x) * 4;
    if (up.data[i + 3] > 0) {
      assert.equal(
        up.data[i],
        30,
        `expected zero white halo bleed at x=${x} (A=${up.data[i + 3]}), got R=${up.data[i]}`,
      );
    }
  }
});

test("decodeUpscaleTensor supports 2x native, 4x->2x box super-sampling, 3x->2x resampling, NHWC, and alpha preservation", () => {
  const srcW = 3;
  const srcH = 2;
  const srcRgba = new Uint8ClampedArray(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH; i++) {
    srcRgba[i * 4] = 80;
    srcRgba[i * 4 + 1] = 120;
    srcRgba[i * 4 + 2] = 160;
    srcRgba[i * 4 + 3] = i % 2 === 0 ? 255 : 100;
  }
  const { pw, ph } = rgbaToPaddedNCHW(srcRgba, srcW, srcH, 8);
  assert.equal(pw, 8);
  assert.equal(ph, 8);

  // 1. 4x -> 2x Super-Sampling (e.g. realesr-general-x4v3 / 4x_SPAN):
  // Fill each 2x2 subpixel block of the 4x output with [0.2, 0.4, 0.6, 0.8] -> exact average = 0.5 -> 128!
  const out4W = pw * 4;
  const out4H = ph * 4;
  const plane4 = out4W * out4H;
  const data4 = new Float32Array(3 * plane4);
  for (let y = 0; y < out4H; y++) {
    for (let x = 0; x < out4W; x++) {
      const q = (y & 1) * 2 + (x & 1);
      const valR = [0.2, 0.4, 0.6, 0.8][q];
      const idx = y * out4W + x;
      data4[idx] = valR;
      data4[plane4 + idx] = 0.5;
      data4[plane4 * 2 + idx] = 1.0;
    }
  }
  const ss = decodeUpscaleTensor(
    { dims: [1, 3, out4H, out4W], data: data4 },
    srcRgba,
    srcW,
    srcH,
    pw,
    ph,
    2,
  );
  assert.equal(ss.modelScale, 4);
  assert.equal(ss.width, srcW * 2);
  assert.equal(ss.height, srcH * 2);
  assert.equal(ss.rgba[0], 128); // exact 4-subpixel average of [0.2, 0.4, 0.6, 0.8] * 255
  assert.equal(ss.rgba[1], 128);
  assert.equal(ss.rgba[2], 255);
  assert.ok(ss.rgba[3] > 0 && ss.rgba[3] <= 255);

  // 2. Native 2x NHWC in [0, 255] range
  const out2W = pw * 2;
  const out2H = ph * 2;
  const data2NHWC = new Float32Array(out2W * out2H * 3);
  for (let i = 0; i < out2W * out2H; i++) {
    data2NHWC[i * 3] = 200;
    data2NHWC[i * 3 + 1] = 100;
    data2NHWC[i * 3 + 2] = 50;
  }
  const native2 = decodeUpscaleTensor(
    { dims: [1, out2H, out2W, 3], data: data2NHWC },
    srcRgba,
    srcW,
    srcH,
    pw,
    ph,
    2,
  );
  assert.equal(native2.modelScale, 2);
  assert.equal(native2.rgba[0], 200);
  assert.equal(native2.rgba[1], 100);
  assert.equal(native2.rgba[2], 50);

  // 3. 3x -> 2x resampling
  const out3W = pw * 3;
  const out3H = ph * 3;
  const data3 = new Float32Array(3 * out3W * out3H).fill(0.5);
  const res3 = decodeUpscaleTensor(
    { dims: [1, 3, out3H, out3W], data: data3 },
    srcRgba,
    srcW,
    srcH,
    pw,
    ph,
    2,
  );
  assert.equal(res3.modelScale, 3);
  assert.equal(res3.width, srcW * 2);
  assert.equal(res3.height, srcH * 2);
  assert.equal(res3.rgba[0], 128);

  // 4. Rejects unsupported scale (e.g. 5x)
  assert.throws(
    () =>
      decodeUpscaleTensor(
        { dims: [1, 3, ph * 5, pw * 5], data: new Float32Array(3 * ph * pw * 25) },
        srcRgba,
        srcW,
        srcH,
        pw,
        ph,
        2,
      ),
    /不支持的模型输出倍率/,
  );
});
