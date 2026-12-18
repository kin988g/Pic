import test from "node:test";
import assert from "node:assert/strict";
import {
  inpaintDiffusion,
  inpaintRegions,
  computeInpaintROI,
  groupBoxesIntoROIs,
  featherBlendPatch,
  resolveInpaintROIProfile,
  getLastInpaintDevice,
} from "./inpaint.js";
import {
  refreshBridgeStatus,
  setBridgeConfig,
} from "./ai-bridge.js";
import { modelManager } from "./onnx-pool.js";
import {
  cropRgba,
  decodeInpaintTensor,
  padRgbaAndMaskToAlign,
  resolveInpaintModelSpec,
} from "./inpaint-codec.js";

test("inpaintDiffusion reconstructs horizontal gradient hole smoothly and keeps mask===0 pixels 100% bit-exact", () => {
  const w = 64;
  const h = 48;
  const original = new Uint8ClampedArray(w * h * 4);
  const corrupted = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8Array(w * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const o = idx * 4;
      const r = 40 + x * 3;
      const g = 60 + x * 2;
      const b = 180 - x;
      original[o] = r;
      original[o + 1] = g;
      original[o + 2] = b;
      original[o + 3] = 255;

      const inHole = x >= 22 && x < 42 && y >= 16 && y < 32;
      if (inHole) {
        mask[idx] = 1;
        // Inject harsh contrasting "text/watermark" noise inside the hole
        corrupted[o] = 255;
        corrupted[o + 1] = 10;
        corrupted[o + 2] = 10;
        corrupted[o + 3] = 255;
      } else {
        corrupted[o] = r;
        corrupted[o + 1] = g;
        corrupted[o + 2] = b;
        corrupted[o + 3] = 255;
      }
    }
  }

  const snapshot = corrupted.slice();
  const repaired = inpaintDiffusion(corrupted, mask, w, h, 6);

  // Input buffer must not be mutated
  assert.deepEqual(corrupted, snapshot);

  let holeErrSum = 0;
  let holeMaxErr = 0;
  let holePixels = 0;

  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mask[i] === 0) {
      assert.equal(repaired[o], original[o]);
      assert.equal(repaired[o + 1], original[o + 1]);
      assert.equal(repaired[o + 2], original[o + 2]);
      assert.equal(repaired[o + 3], original[o + 3]);
    } else {
      const err =
        (Math.abs(repaired[o] - original[o]) +
          Math.abs(repaired[o + 1] - original[o + 1]) +
          Math.abs(repaired[o + 2] - original[o + 2])) /
        3;
      holeErrSum += err;
      if (err > holeMaxErr) holeMaxErr = err;
      holePixels++;
    }
  }

  const meanErr = holeErrSum / holePixels;
  assert.ok(
    meanErr < 4.5,
    `expected horizontal gradient mean error < 4.5, got ${meanErr.toFixed(2)}`,
  );
  assert.ok(
    holeMaxErr < 12,
    `expected horizontal gradient max error < 12, got ${holeMaxErr.toFixed(2)}`,
  );
});

test("inpaintDiffusion reconstructs diagonal 2D gradient smoothly with seamless borders", () => {
  const w = 64;
  const h = 64;
  const original = new Uint8ClampedArray(w * h * 4);
  const corrupted = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8Array(w * h);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      const o = idx * 4;
      const r = Math.min(255, 25 + Math.round(x * 1.8 + y * 1.4));
      const g = Math.min(255, 35 + Math.round(x * 1.2 + y * 1.6));
      const b = Math.max(0, 220 - Math.round(x * 1.1 + y * 0.9));
      original[o] = r;
      original[o + 1] = g;
      original[o + 2] = b;
      original[o + 3] = 255;

      const inHole = x >= 24 && x < 40 && y >= 24 && y < 40;
      if (inHole) {
        mask[idx] = 1;
        corrupted[o] = 0;
        corrupted[o + 1] = 255;
        corrupted[o + 2] = 0;
        corrupted[o + 3] = 255;
      } else {
        corrupted[o] = r;
        corrupted[o + 1] = g;
        corrupted[o + 2] = b;
        corrupted[o + 3] = 255;
      }
    }
  }

  const repaired = inpaintDiffusion(corrupted, mask, w, h, 6);

  let errSum = 0;
  let count = 0;
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mask[i] === 0) {
      assert.equal(repaired[o], original[o]);
      assert.equal(repaired[o + 1], original[o + 1]);
      assert.equal(repaired[o + 2], original[o + 2]);
      assert.equal(repaired[o + 3], original[o + 3]);
    } else {
      errSum +=
        (Math.abs(repaired[o] - original[o]) +
          Math.abs(repaired[o + 1] - original[o + 1]) +
          Math.abs(repaired[o + 2] - original[o + 2])) /
        3;
      count++;
    }
  }

  const meanErr = errSum / count;
  assert.ok(
    meanErr < 4.5,
    `expected diagonal gradient mean error < 4.5, got ${meanErr.toFixed(2)}`,
  );

  // Verify no hard jump at the hole border (x=23 -> x=24 across y=32)
  const leftBorder = (32 * w + 23) * 4;
  const insideBorder = (32 * w + 24) * 4;
  assert.ok(
    Math.abs(repaired[insideBorder] - repaired[leftBorder]) < 6,
    "expected seamless border continuity across mask edge",
  );
});

test("inpaintDiffusion handles empty mask and full mask gracefully without corruption", () => {
  const w = 16;
  const h = 16;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(120);
  const emptyMask = new Uint8Array(w * h);
  const fullMask = new Uint8Array(w * h).fill(1);

  assert.deepEqual(inpaintDiffusion(rgba, emptyMask, w, h, 6), rgba);
  assert.deepEqual(inpaintDiffusion(rgba, fullMask, w, h, 6), rgba);
});

test("computeInpaintROI pads context automatically, clamps to image bounds, and caps inference size", () => {
  // Near top-left corner: padding must clamp to 0 without going negative
  const corner = computeInpaintROI(
    [{ x: 10, y: 8, w: 60, h: 40 }],
    1000,
    800,
    0.65,
    512,
  );
  assert.equal(corner.x, 0);
  assert.equal(corner.y, 0);
  assert.equal(corner.w, 10 + 60 + Math.round(60 * 0.65)); // 109
  assert.equal(corner.h, 8 + 40 + Math.round(40 * 0.65)); // 74
  assert.equal(corner.scale, 1);
  assert.equal(corner.inferWidth, corner.w);
  assert.equal(corner.inferHeight, corner.h);

  // Multiple boxes merged and padded near bottom-right: never exceeds image width/height
  const multi = computeInpaintROI(
    [
      { x: 1500, y: 1400, w: 300, h: 200 },
      [1750, 1550, 220, 220],
    ],
    2000,
    1800,
    0.65,
    512,
  );
  assert.ok(multi.x >= 0 && multi.y >= 0);
  assert.ok(multi.x + multi.w <= 2000);
  assert.ok(multi.y + multi.h <= 1800);
  assert.equal(multi.union.x, 1500);
  assert.equal(multi.union.y, 1400);
  assert.equal(multi.union.w, 470);
  assert.equal(multi.union.h, 370);
  // Larger than 512 => downscaled proportionally so max infer side === 512
  assert.ok(multi.w > 512 || multi.h > 512);
  assert.ok(multi.inferWidth <= 512 && multi.inferHeight <= 512);
  assert.equal(Math.max(multi.inferWidth, multi.inferHeight), 512);
  assert.ok(multi.scale > 0 && multi.scale < 1);

  // Empty / invalid boxes return null
  assert.equal(computeInpaintROI([], 1000, 1000), null);
  assert.equal(computeInpaintROI([{ x: 0, y: 0, w: 0, h: 10 }], 1000, 1000), null);
});

test("groupBoxesIntoROIs merges nearby boxes and separates distant regions", () => {
  const groups = groupBoxesIntoROIs(
    [
      { x: 40, y: 40, w: 80, h: 30 },
      { x: 60, y: 75, w: 90, h: 30 }, // close to box 0 => merged
      { x: 1600, y: 1600, w: 120, h: 50 }, // far away => independent ROI
    ],
    2000,
    2000,
    0.65,
    512,
  );
  assert.equal(groups.length, 2);
  const sizes = groups.map((g) => g.boxes.length).sort((a, b) => a - b);
  assert.deepEqual(sizes, [1, 2]);
});

test("featherBlendPatch smoothly transitions across mask boundary without abrupt steps", () => {
  const w = 40;
  const h = 40;
  const dst = new Uint8ClampedArray(w * h * 4);
  const src = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8Array(w * h);

  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    dst[o] = 20;
    dst[o + 1] = 20;
    dst[o + 2] = 20;
    dst[o + 3] = 255;

    src[o] = 220;
    src[o + 1] = 220;
    src[o + 2] = 220;
    src[o + 3] = 255;
  }

  for (let y = 15; y < 25; y++) {
    for (let x = 15; x < 25; x++) {
      mask[y * w + x] = 1;
    }
  }

  const blended = featherBlendPatch(dst, src, mask, w, h, 4);

  // Inside mask: 100% src (220)
  assert.equal(blended[(20 * w + 20) * 4], 220);
  // Far outside mask (x=5, dist=10 >= 4): 100% dst (20)
  assert.equal(blended[(20 * w + 5) * 4], 20);
  // Boundary pixel at x=15 (mask=1) -> x=14 (d=1) -> x=13 (d=2) -> x=12 (d=3) -> x=11 (d=4)
  const v0 = blended[(20 * w + 15) * 4];
  const v1 = blended[(20 * w + 14) * 4];
  const v2 = blended[(20 * w + 13) * 4];
  const v3 = blended[(20 * w + 12) * 4];
  const v4 = blended[(20 * w + 11) * 4];

  assert.equal(v0, 220);
  assert.equal(v4, 20);
  assert.ok(v0 > v1 && v1 > v2 && v2 > v3 && v3 > v4, `expected strictly decreasing feather ramp: ${[v0, v1, v2, v3, v4]}`);

  // Max per-pixel step across the 200-level jump must be smooth (much less than 200)
  const steps = [v0 - v1, v1 - v2, v2 - v3, v3 - v4];
  assert.ok(
    Math.max(...steps) <= 105,
    `expected smooth feather steps, got ${steps.join(",")}`,
  );

  // Zero feather performs crisp mask replacement
  const crisp = featherBlendPatch(dst, src, mask, w, h, 0);
  assert.equal(crisp[(20 * w + 15) * 4], 220);
  assert.equal(crisp[(20 * w + 14) * 4], 20);
});

test("inpaint engine registers with shared onnx-pool modelManager", async () => {
  await modelManager.acquire("inpaint");
  assert.equal(modelManager.isLoaded("inpaint"), true);
  await modelManager.release("inpaint");
  assert.equal(modelManager.isLoaded("inpaint"), false);
});

test("inpaintDiffusion multi-scale pyramid removes large 60x40 hole on grainy gradient without medial-axis cliffs", () => {
  const w = 140;
  const h = 100;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8Array(w * h);
  const gt = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const base = 100 + (x / w) * 80 + (y / h) * 30;
      const hash = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const grain = (hash - Math.floor(hash) - 0.5) * 10;
      const v = Math.max(0, Math.min(255, Math.round(base + grain)));
      gt[y * w + x] = base;
      const i = (y * w + x) * 4;
      rgba[i] = rgba[i + 1] = rgba[i + 2] = v;
      rgba[i + 3] = 255;
      if (x >= 40 && x < 100 && y >= 30 && y < 70) {
        mask[y * w + x] = 1;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 20;
      }
    }
  }
  const out = inpaintDiffusion(rgba, mask, w, h, 6);
  let mae = 0;
  let cnt = 0;
  let maxJump = 0;
  for (let y = 30; y < 70; y++) {
    for (let x = 40; x < 100; x++) {
      const v = out[(y * w + x) * 4];
      mae += Math.abs(v - gt[y * w + x]);
      if (x > 40) {
        maxJump = Math.max(maxJump, Math.abs(v - out[(y * w + x - 1) * 4]));
      }
      cnt++;
    }
  }
  assert.ok(mae / cnt < 3.5, `expected large-hole MAE < 3.5, got ${(mae / cnt).toFixed(2)}`);
  assert.ok(maxJump < 16, `expected no medial-axis cliff (<16), got maxJump=${maxJump}`);
});

test("inpaint-codec detects LaMa/MI-GAN specs, pads dynamic ROIs to multiple of 8, and decodes [-1,1]/[0,1]/uint8 tensors", () => {
  const miganSpec = resolveInpaintModelSpec({
    inputNames: ["image", "mask"],
    outputNames: ["result"],
    inputMetadata: {
      image: { type: "uint8", shape: [1, 3, 512, 512] },
      mask: { type: "uint8", shape: [1, 1, 512, 512] },
    },
  });
  assert.equal(miganSpec.isUint8, true);
  assert.equal(miganSpec.invertMask, true);
  assert.equal(miganSpec.fixedWidth, 512);
  assert.equal(miganSpec.fixedHeight, 512);

  const lamaDynamic = resolveInpaintModelSpec({
    inputNames: ["image", "mask"],
    outputNames: ["output"],
    inputMetadata: {
      image: { type: "float32", shape: [1, 3, "H", "W"] },
      mask: { type: "float32", shape: [1, 1, "H", "W"] },
    },
  });
  assert.equal(lamaDynamic.isUint8, false);
  assert.equal(lamaDynamic.fixedWidth, null);
  assert.equal(lamaDynamic.fixedHeight, null);

  // Pad 13x11 ROI -> 16x16 with edge replication and zero-padded mask, then crop back bit-exact
  const w = 13;
  const h = 11;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = x * 15;
      rgba[i + 1] = y * 20;
      rgba[i + 2] = 99;
      rgba[i + 3] = 255;
      if (x === w - 1 && y === h - 1) mask[y * w + x] = 1;
    }
  }
  const padded = padRgbaAndMaskToAlign(rgba, mask, w, h, 8);
  assert.equal(padded.pw, 16);
  assert.equal(padded.ph, 16);
  // Bottom-right padded pixel replicates (12, 10) color, while mask stays 0 outside valid region
  const padCorner = (15 * 16 + 15) * 4;
  assert.equal(padded.rgba[padCorner], 12 * 15);
  assert.equal(padded.rgba[padCorner + 1], 10 * 20);
  assert.equal(padded.mask[15 * 16 + 15], 0);
  const cropped = cropRgba(padded.rgba, padded.pw, w, h);
  assert.deepEqual([...cropped], [...rgba]);

  // Decode [-1, 1] NCHW tensor
  const t = {
    dims: [1, 3, 1, 2],
    data: new Float32Array([-1, 1, 0, 0, 1, -1]),
  };
  const decoded = decodeInpaintTensor(t, 2, 1);
  assert.deepEqual([...decoded], [0, 128, 255, 255, 255, 128, 0, 255]);
});

test("resolveInpaintROIProfile selects 1024px/0.75/384 for CUDA Big-LaMa vs 512px for MI-GAN and offline fallback", async () => {
  try {
    // 1) Bridge reports Big-LaMa
    setBridgeConfig({ enabled: true, endpoint: "http://127.0.0.1:7866" });
    await refreshBridgeStatus(async () => ({
      ok: true,
      json: async () => ({
        version: "2.0.0",
        device: "NVIDIA GeForce RTX 3090 (24GB CUDA)",
        provider: "CUDAExecutionProvider",
        capabilities: ["inpaint"],
        models: { inpaint: "big-lama" },
        engines: { inpaint: ["big-lama", "migan"] },
      }),
    }));
    const lamaProfile = resolveInpaintROIProfile();
    assert.equal(lamaProfile.isBigLama, true);
    assert.equal(lamaProfile.targetSize, 1024);
    assert.equal(lamaProfile.padRatio, 0.75);
    assert.equal(lamaProfile.minBoxSize, 384);

    // Small box gets expanded to 384x384 minimum FFC context window without squashing
    const smallRoi = computeInpaintROI(
      [{ x: 480, y: 480, w: 64, h: 40 }],
      1024,
      1024,
      lamaProfile.padRatio,
      lamaProfile.targetSize,
      lamaProfile.minBoxSize,
    );
    assert.equal(smallRoi.w, 384);
    assert.equal(smallRoi.h, 384);
    assert.equal(smallRoi.scale, 1);
    assert.equal(smallRoi.inferWidth, 384);
    assert.equal(smallRoi.inferHeight, 384);

    // Large 400x200 box on 1024x1024 keeps full native 1000x500 (<= 1024) instead of squashing to 512!
    const largeLamaRoi = computeInpaintROI(
      [{ x: 312, y: 412, w: 400, h: 200 }],
      1024,
      1024,
      lamaProfile.padRatio,
      lamaProfile.targetSize,
      lamaProfile.minBoxSize,
    );
    assert.equal(largeLamaRoi.scale, 1);
    assert.ok(largeLamaRoi.inferWidth > 512, `expected full-res inferWidth > 512, got ${largeLamaRoi.inferWidth}`);

    // Explicit engine="migan" forces 512px profile even when Big-LaMa is available
    const forcedMiganProfile = resolveInpaintROIProfile({ engine: "migan" });
    assert.equal(forcedMiganProfile.isBigLama, false);
    assert.equal(forcedMiganProfile.targetSize, 512);
    assert.equal(forcedMiganProfile.minBoxSize, 0);

    // 2) Bridge reports MI-GAN only
    await refreshBridgeStatus(async () => ({
      ok: true,
      json: async () => ({
        version: "2.0.0",
        device: "NVIDIA GeForce RTX 3090 (24GB CUDA)",
        provider: "CUDAExecutionProvider",
        capabilities: ["inpaint"],
        models: { inpaint: "migan" },
        engines: { inpaint: ["migan"] },
      }),
    }));
    const miganProfile = resolveInpaintROIProfile();
    assert.equal(miganProfile.isBigLama, false);
    assert.equal(miganProfile.targetSize, 512);
    assert.equal(miganProfile.padRatio, 0.65);
    assert.equal(miganProfile.minBoxSize, 0);

    const largeMiganRoi = computeInpaintROI(
      [{ x: 312, y: 412, w: 400, h: 200 }],
      1024,
      1024,
      miganProfile.padRatio,
      miganProfile.targetSize,
      miganProfile.minBoxSize,
    );
    assert.equal(Math.max(largeMiganRoi.inferWidth, largeMiganRoi.inferHeight), 512);
    assert.ok(largeMiganRoi.scale < 1);

    // 3) Bridge offline -> browser fallback keeps 512px
    setBridgeConfig({ enabled: false });
    const offlineProfile = resolveInpaintROIProfile();
    assert.equal(offlineProfile.isBigLama, false);
    assert.equal(offlineProfile.targetSize, 512);
    assert.equal(offlineProfile.minBoxSize, 0);
  } finally {
    setBridgeConfig({ enabled: false });
  }
});

function createMockCanvas(width, height, initRgba = null) {
  const data = initRgba ? new Uint8ClampedArray(initRgba) : new Uint8ClampedArray(width * height * 4);
  const canvas = {
    width,
    height,
    _data: data,
    getContext() {
      return {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: "high",
        drawImage(src, ...args) {
          if (args.length === 4) {
            const [, , dw, dh] = args;
            if (src._data && dw === canvas.width && dh === canvas.height && src.width === dw && src.height === dh) {
              canvas._data.set(src._data);
            }
            return;
          }
          if (args.length === 8) {
            const [sx, sy, sw, sh, dx, dy, dw, dh] = args;
            for (let y = 0; y < dh; y++) {
              const srcY = Math.min(src.height - 1, Math.floor(sy + (y + 0.5) * (sh / dh)));
              for (let x = 0; x < dw; x++) {
                const srcX = Math.min(src.width - 1, Math.floor(sx + (x + 0.5) * (sw / dw)));
                const so = (srcY * src.width + srcX) * 4;
                const doff = ((dy + y) * canvas.width + (dx + x)) * 4;
                canvas._data[doff] = src._data[so];
                canvas._data[doff + 1] = src._data[so + 1];
                canvas._data[doff + 2] = src._data[so + 2];
                canvas._data[doff + 3] = src._data[so + 3];
              }
            }
          }
        },
        getImageData(x, y, w, h) {
          const out = new Uint8ClampedArray(w * h * 4);
          for (let row = 0; row < h; row++) {
            const srcStart = ((y + row) * canvas.width + x) * 4;
            out.set(canvas._data.subarray(srcStart, srcStart + w * 4), row * w * 4);
          }
          return { data: out, width: w, height: h };
        },
        createImageData(w, h) {
          return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
        },
        putImageData(imgData, dx, dy) {
          const { data: src, width: w, height: h } = imgData;
          for (let row = 0; row < h; row++) {
            const dstStart = ((dy + row) * canvas.width + dx) * 4;
            canvas._data.set(src.subarray(row * w * 4, (row + 1) * w * 4), dstStart);
          }
        },
      };
    },
  };
  return canvas;
}

test("inpaintRegions routes Big-LaMa at native >512px ROI, MI-GAN at 512px, and falls back to Telea diffusion on error", async () => {
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevImageData = globalThis.ImageData;
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "canvas");
      const c = createMockCanvas(1, 1);
      return new Proxy(c, {
        set(target, prop, value) {
          target[prop] = value;
          if (prop === "width" || prop === "height") {
            const nw = Math.max(0, target.width || 0);
            const nh = Math.max(0, target.height || 0);
            target._data = new Uint8ClampedArray(nw * nh * 4);
          }
          return true;
        },
      });
    },
  };
  globalThis.ImageData = undefined;

  try {
    const W = 768;
    const H = 768;
    const clean = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) {
      clean[i * 4] = 90;
      clean[i * 4 + 1] = 130;
      clean[i * 4 + 2] = 170;
      clean[i * 4 + 3] = 255;
    }
    const corrupted = clean.slice();
    // Large 280x160 hole in the center
    const hole = { x: 244, y: 304, w: 280, h: 160 };
    for (let y = hole.y; y < hole.y + hole.h; y++) {
      for (let x = hole.x; x < hole.x + hole.w; x++) {
        const o = (y * W + x) * 4;
        corrupted[o] = 250;
        corrupted[o + 1] = 20;
        corrupted[o + 2] = 20;
      }
    }
    const srcCanvas = createMockCanvas(W, H, corrupted);

    // A) Big-LaMa bridge active -> full-res ROI (>512px) sent to /v1/inpaint
    const sentSizes = [];
    setBridgeConfig({ enabled: true, endpoint: "http://127.0.0.1:7866" });
    await refreshBridgeStatus(async () => ({
      ok: true,
      json: async () => ({
        version: "2.0.0",
        device: "NVIDIA GeForce RTX 3090 (24GB CUDA)",
        provider: "CUDAExecutionProvider",
        capabilities: ["inpaint"],
        models: { inpaint: "big-lama" },
        engines: { inpaint: ["big-lama", "migan"] },
      }),
    }));

    globalThis.fetch = async (url, init) => {
      assert.equal(url, "http://127.0.0.1:7866/v1/inpaint");
      const body = JSON.parse(init.body);
      sentSizes.push({ w: body.width, h: body.height, maxSide: body.maxSide });
      const buf = new Uint8ClampedArray(body.width * body.height * 4);
      for (let i = 0; i < body.width * body.height; i++) {
        buf[i * 4] = 90;
        buf[i * 4 + 1] = 130;
        buf[i * 4 + 2] = 170;
        buf[i * 4 + 3] = 255;
      }
      return {
        ok: true,
        headers: new Headers({
          "x-image-width": String(body.width),
          "x-image-height": String(body.height),
          "x-provider": "PyTorch-CUDA-BigLaMa",
          "x-model": "big-lama",
          "x-time-ms": "95",
        }),
        arrayBuffer: async () => buf.buffer,
      };
    };

    const lamaOut = await inpaintRegions(srcCanvas, [hole], { normalized: false });
    assert.equal(sentSizes.length, 1);
    assert.ok(sentSizes[0].w > 512, `Big-LaMa should receive >512px ROI, got ${sentSizes[0].w}x${sentSizes[0].h}`);
    assert.equal(sentSizes[0].maxSide, 1024);
    assert.equal(getLastInpaintDevice(), "CUDA Big-LaMa");
    // Inside hole repaired cleanly & outside pixel strictly untouched
    assert.equal(lamaOut._data[(380 * W + 380) * 4], 90);
    assert.equal(lamaOut._data[(10 * W + 10) * 4], 90);

    // B) MI-GAN bridge active -> ROI capped at 512px and device tagged "CUDA MI-GAN"
    sentSizes.length = 0;
    await refreshBridgeStatus(async () => ({
      ok: true,
      json: async () => ({
        version: "2.0.0",
        device: "NVIDIA GeForce RTX 3090 (24GB CUDA)",
        provider: "CUDAExecutionProvider",
        capabilities: ["inpaint"],
        models: { inpaint: "migan" },
        engines: { inpaint: ["migan"] },
      }),
    }));
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      sentSizes.push({ w: body.width, h: body.height, maxSide: body.maxSide });
      const buf = new Uint8ClampedArray(body.width * body.height * 4);
      for (let i = 0; i < body.width * body.height; i++) {
        buf[i * 4] = 90;
        buf[i * 4 + 1] = 130;
        buf[i * 4 + 2] = 170;
        buf[i * 4 + 3] = 255;
      }
      return {
        ok: true,
        headers: new Headers({
          "x-image-width": String(body.width),
          "x-image-height": String(body.height),
          "x-provider": "CUDAExecutionProvider",
          "x-model": "migan",
          "x-time-ms": "42",
        }),
        arrayBuffer: async () => buf.buffer,
      };
    };
    await inpaintRegions(srcCanvas, [hole], { normalized: false });
    assert.equal(sentSizes.length, 1);
    assert.ok(Math.max(sentSizes[0].w, sentSizes[0].h) <= 512);
    assert.equal(sentSizes[0].maxSide, 512);
    assert.equal(getLastInpaintDevice(), "CUDA MI-GAN");

    // C) Bridge throws network error -> falls back cleanly to Telea/pyramid diffusion
    globalThis.fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const fallbackOut = await inpaintRegions(
      createMockCanvas(128, 128, (() => {
        const d = new Uint8ClampedArray(128 * 128 * 4);
        for (let i = 0; i < 128 * 128; i++) {
          d[i * 4] = 120;
          d[i * 4 + 1] = 140;
          d[i * 4 + 2] = 160;
          d[i * 4 + 3] = 255;
        }
        for (let y = 50; y < 78; y++) {
          for (let x = 50; x < 78; x++) {
            const o = (y * 128 + x) * 4;
            d[o] = 255;
            d[o + 1] = 0;
            d[o + 2] = 0;
          }
        }
        return d;
      })()),
      [{ x: 50, y: 50, w: 28, h: 28 }],
      { normalized: false, featherPx: 0 },
    );
    assert.equal(getLastInpaintDevice(), "CPU Diffusion");
    assert.ok(Math.abs(fallbackOut._data[(64 * 128 + 64) * 4] - 120) <= 3);
    assert.equal(fallbackOut._data[(10 * 128 + 10) * 4], 120);
  } finally {
    setBridgeConfig({ enabled: false });
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    globalThis.ImageData = prevImageData;
  }
});
