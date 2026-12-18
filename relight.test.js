import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RELIGHT,
  activeRelight,
  applyRelight,
  applyRelightSmart,
  clearRelightCache,
  computeInteriorDistance,
  normalizeRelight,
  parseHexRgb,
  resolveEnvColor,
} from "./relight.js";
import { setBridgeConfig, refreshBridgeStatus } from "./ai-bridge.js";

test("normalizeRelight preserves backward-compatible off default and clamps ranges", () => {
  assert.deepEqual(normalizeRelight(undefined), DEFAULT_RELIGHT);
  assert.equal(activeRelight(undefined), false);
  const clamped = normalizeRelight({
    preset: "dark-rim",
    strength: 180,
    angle: -300,
    rim: -20,
    wrap: 999,
  });
  assert.equal(clamped.preset, "dark-rim");
  assert.equal(clamped.strength, 100);
  assert.equal(clamped.angle, -180);
  assert.equal(clamped.rim, 0);
  assert.equal(clamped.wrap, 100);
  assert.equal(activeRelight(clamped), true);

  assert.deepEqual(parseHexRgb("#2b2f36"), [43, 47, 54]);
  assert.deepEqual(parseHexRgb("#fff"), [255, 255, 255]);
  assert.deepEqual(resolveEnvColor("#000000", "radial-dark"), [36, 41, 49]);
});

test("computeInteriorDistance computes exact distance field inside opaque silhouette", () => {
  const w = 20;
  const h = 20;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 5; y < 15; y++) {
    for (let x = 5; x < 15; x++) {
      const o = (y * w + x) * 4;
      rgba[o] = 100;
      rgba[o + 1] = 100;
      rgba[o + 2] = 100;
      rgba[o + 3] = 255;
    }
  }
  const dist = computeInteriorDistance(rgba, w, h, 20);
  assert.equal(dist[0], 0);
  assert.equal(dist[5 * w + 5], 1);
  assert.ok(dist[10 * w + 10] >= 5, `center distance should be >= 5, got ${dist[10 * w + 10]}`);
});

test("applyRelight adds directional shading + rim separation while keeping alpha and transparent pixels bit-exact", () => {
  const w = 64;
  const h = 64;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Dark matte metal disk centered at (32, 32), radius 22
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const r = Math.hypot(x - 32, y - 32);
      if (r <= 22) {
        rgba[o] = 52;
        rgba[o + 1] = 56;
        rgba[o + 2] = 62;
        rgba[o + 3] = 255;
      } else {
        rgba[o] = 10;
        rgba[o + 1] = 20;
        rgba[o + 2] = 30;
        rgba[o + 3] = 0;
      }
    }
  }
  const copy = rgba.slice();
  applyRelight(rgba, w, h, { preset: "dark-rim" }, [28, 32, 40]);

  // 1. Alpha and transparent pixels are strictly untouched
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    assert.equal(rgba[o + 3], copy[o + 3]);
    if (copy[o + 3] === 0) {
      assert.equal(rgba[o], copy[o]);
      assert.equal(rgba[o + 1], copy[o + 1]);
      assert.equal(rgba[o + 2], copy[o + 2]);
    }
  }

  // 2. Top-left lit edge (towards -42° light) is brighter than bottom-right shadow edge
  const topLeftIdx = (18 * w + 18) * 4;
  const botRightIdx = (46 * w + 46) * 4;
  const lumTL = rgba[topLeftIdx] + rgba[topLeftIdx + 1] + rgba[topLeftIdx + 2];
  const lumBR = rgba[botRightIdx] + rgba[botRightIdx + 1] + rgba[botRightIdx + 2];
  assert.ok(
    lumTL > lumBR + 20,
    `expected lit side (${lumTL}) > shadow side (${lumBR}) by > 20`,
  );

  // 3. Rim light brightens outer silhouette edge compared to original matte 52/56/62
  const rimEdgeIdx = (17 * w + 17) * 4;
  assert.ok(
    rgba[rimEdgeIdx + 2] > 68,
    `expected cool rim light to lift silhouette edge B > 68, got ${rgba[rimEdgeIdx + 2]}`,
  );

  // 4. Off preset is a strict no-op
  const offBuf = copy.slice();
  applyRelight(offBuf, w, h, { preset: "off" }, [28, 32, 40]);
  assert.deepEqual([...offBuf], [...copy]);
});

test("applyRelight 2.5D fallback preserves dark anodized albedo across studio-soft, dark-rim, metallic, and sculpt", () => {
  const w = 96;
  const h = 96;
  const base = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (Math.abs(x - 48) <= 24 && Math.abs(y - 48) <= 32) {
        base[o] = 44;
        base[o + 1] = 46;
        base[o + 2] = 50;
        base[o + 3] = 255;
      }
    }
  }
  const origLum = 0.2126 * 44 + 0.7152 * 46 + 0.0722 * 50;

  for (const preset of ["studio-soft", "dark-rim", "metallic", "sculpt"]) {
    const buf = base.slice();
    const env = preset === "studio-soft" ? [232, 236, 242] : [36, 41, 49];
    applyRelight(buf, w, h, { preset }, env);
    const lums = [];
    for (let i = 0; i < w * h; i++) {
      if (buf[i * 4 + 3] === 255) {
        lums.push(
          0.2126 * buf[i * 4] + 0.7152 * buf[i * 4 + 1] + 0.0722 * buf[i * 4 + 2],
        );
      }
    }
    lums.sort((a, b) => a - b);
    const med = lums[Math.floor(lums.length / 2)];
    const driftPct = Math.abs((med - origLum) / origLum) * 100;
    assert.ok(
      driftPct <= 8,
      `2.5D ${preset} drifted dark anodized median by ${driftPct.toFixed(1)}% (L0=${origLum.toFixed(1)}, L1=${med.toFixed(1)})`,
    );
  }
});

test("applyRelightSmart routes to RTX 3090 IC-Light with LRU caching and falls back cleanly when offline", async () => {
  clearRelightCache();
  const w = 4,
    h = 4;
  const src = new Uint8ClampedArray(w * h * 4).fill(200);
  // Offline fallback uses local 2.5D relight
  setBridgeConfig({ enabled: false });
  const bufLocal = src.slice();
  const rLocal = await applyRelightSmart(
    bufLocal,
    w,
    h,
    { preset: "dark-rim" },
    [28, 32, 40],
  );
  assert.equal(rLocal.engine, "local-2.5d");

  // Online IC-Light sidecar routes to /v1/relight and caches repeat calls
  let postCount = 0;
  const fakeRelit = new Uint8ClampedArray(w * h * 4).fill(144);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.endsWith("/health")) {
      return {
        ok: true,
        json: async () => ({
          version: "2.0.0",
          device: "RTX 3090",
          provider: "CUDAExecutionProvider",
          capabilities: ["relight"],
          models: { relight: "ic-light-sd15-fc" },
        }),
      };
    }
    postCount++;
    return {
      ok: true,
      headers: new Headers({
        "x-image-width": String(w),
        "x-image-height": String(h),
        "x-provider": "PyTorch-CUDA-ICLight",
        "x-elapsed-ms": "1150",
      }),
      arrayBuffer: async () => fakeRelit.buffer,
    };
  };
  try {
    setBridgeConfig({ enabled: true, endpoint: "http://127.0.0.1:7865" });
    await refreshBridgeStatus();

    const buf1 = src.slice();
    const r1 = await applyRelightSmart(
      buf1,
      w,
      h,
      { preset: "dark-rim" },
      [28, 32, 40],
    );
    assert.equal(r1.engine, "ic-light");
    assert.equal(buf1[0], 144);
    assert.equal(postCount, 1);

    // Identical image + settings hits LRU cache with zero extra HTTP call
    const buf2 = src.slice();
    const r2 = await applyRelightSmart(
      buf2,
      w,
      h,
      { preset: "dark-rim" },
      [28, 32, 40],
    );
    assert.equal(r2.engine, "ic-light");
    assert.equal(r2.cached, true);
    assert.equal(buf2[0], 144);
    assert.equal(postCount, 1);
  } finally {
    globalThis.fetch = origFetch;
    setBridgeConfig({ enabled: false });
    clearRelightCache();
  }
});
