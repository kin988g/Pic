import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeDefringe,
  unmixPixel,
  unmixForeground,
  applyDefringe,
  drawBacklight,
} from "./defringe.js";

test("normalizeDefringe defaults to zero and clamps invalid or out-of-range values", () => {
  assert.deepEqual(normalizeDefringe(), { strength: 0, halo: 0 });
  assert.deepEqual(normalizeDefringe(null), { strength: 0, halo: 0 });
  assert.deepEqual(
    normalizeDefringe({ strength: -0.5, halo: 2.4 }),
    { strength: 0, halo: 1 },
  );
  assert.deepEqual(
    normalizeDefringe({ strength: NaN, halo: "0.5" }),
    { strength: 0, halo: 0 },
  );
  assert.deepEqual(
    normalizeDefringe({ strength: 0.45, halo: 0.4 }),
    { strength: 0.45, halo: 0.4 },
  );
});

test("applyDefringe skips modification when strength <= 0", () => {
  const rgba = new Uint8ClampedArray([
    240, 240, 240, 128,
    20, 25, 30, 255,
  ]);
  const snapshot = new Uint8ClampedArray(rgba);
  applyDefringe(rgba, 2, 1, 0);
  assert.deepEqual(rgba, snapshot);
  applyDefringe(rgba, 2, 1, -0.5);
  assert.deepEqual(rgba, snapshot);
});

test("applyDefringe pulls white-contaminated semi-transparent edges toward dark foreground while preserving opaque and transparent pixels", () => {
  // 5x5 grid:
  // (2,2) is opaque dark subject (20, 24, 30, 255)
  // (2,1) is opaque near-threshold subject (22, 26, 32, 235)
  // (1,2) is 3x3 semi-transparent white-fringed edge (240, 240, 240, 128)
  // (0,2) is 5x5 outer-ring low-alpha fringed noise (245, 245, 245, 20)
  // (4,4) is fully transparent pixel (250, 250, 250, 0)
  const w = 5;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const setPx = (x, y, r, g, b, a) => {
    const i = (y * w + x) * 4;
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  };
  const getPx = (x, y) => {
    const i = (y * w + x) * 4;
    return [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
  };

  setPx(2, 2, 20, 24, 30, 255);
  setPx(2, 1, 22, 26, 32, 235);
  setPx(1, 2, 240, 240, 240, 128);
  setPx(0, 2, 245, 245, 245, 20);
  setPx(4, 4, 250, 250, 250, 0);

  applyDefringe(rgba, w, h, 0.8);

  // Opaque pixels (alpha >= 235) must remain completely untouched
  assert.deepEqual(getPx(2, 2), [20, 24, 30, 255]);
  assert.deepEqual(getPx(2, 1), [22, 26, 32, 235]);

  // Fully transparent pixels (alpha === 0) must remain completely untouched
  assert.deepEqual(getPx(4, 4), [250, 250, 250, 0]);

  // 3x3 semi-transparent edge should be heavily purified toward dark foreground (~20..32)
  const edge3 = getPx(1, 2);
  assert.ok(edge3[0] < 90 && edge3[1] < 90 && edge3[2] < 90, `expected dark purified RGB, got ${edge3}`);
  assert.equal(edge3[3], 128, "normal anti-aliased alpha should be preserved");

  // 5x5 outer low-alpha fringe should be both color-purified and gently choked
  const edge5 = getPx(0, 2);
  assert.ok(edge5[0] < 80 && edge5[1] < 80 && edge5[2] < 80, `expected outer edge color purified, got ${edge5}`);
  assert.ok(edge5[3] < 20 && edge5[3] > 0, `expected low-alpha edge gently choked, got alpha=${edge5[3]}`);
});

test("drawBacklight skips when halo <= 0 and paints a soft cool radial halo when halo > 0", () => {
  let gradientCalls = 0;
  let fillRectCalls = 0;
  const stops = [];
  const rects = [];
  const ctx = {
    saved: 0,
    restored: 0,
    save() {
      this.saved++;
    },
    restore() {
      this.restored++;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      gradientCalls++;
      this.gradArgs = [x0, y0, r0, x1, y1, r1];
      return {
        addColorStop(offset, color) {
          stops.push([offset, color]);
        },
      };
    },
    fillRect(...args) {
      fillRectCalls++;
      rects.push(args);
    },
  };

  drawBacklight(ctx, [100, 100, 400, 300], 0);
  drawBacklight(ctx, [100, 100, 400, 300], -0.2);
  drawBacklight(ctx, [100, 100, 400, 300], NaN);
  assert.equal(gradientCalls, 0);
  assert.equal(fillRectCalls, 0);

  drawBacklight(ctx, [100, 100, 400, 300], 0.5);
  assert.equal(gradientCalls, 1);
  assert.equal(fillRectCalls, 1);
  assert.equal(ctx.saved, 1);
  assert.equal(ctx.restored, 1);
  assert.deepEqual(ctx.gradArgs, [300, 250, 0, 300, 250, 400 * 0.78]);
  assert.equal(stops[0][0], 0);
  assert.equal(stops[0][1], "rgba(215, 224, 240, 0.11)");
  assert.equal(stops[stops.length - 1][0], 1);
  assert.equal(stops[stops.length - 1][1], "rgba(215, 224, 240, 0)");
  assert.equal(rects.length, 1);
});

test("unmixPixel accurately recovers F from physical mix I = 0.5*F + 0.5*B within error <= 2", () => {
  const cases = [
    { F: [38, 118, 196], B: [248, 248, 248] },
    { F: [195, 84, 32], B: [240, 244, 250] },
    { F: [28, 34, 42], B: [220, 225, 230] },
  ];
  for (const { F, B } of cases) {
    const I = [
      Math.round(0.5 * F[0] + 0.5 * B[0]),
      Math.round(0.5 * F[1] + 0.5 * B[1]),
      Math.round(0.5 * F[2] + 0.5 * B[2]),
    ];
    const withFg = unmixPixel(I, 0.5, F, B);
    const withoutFg = unmixPixel(I, 0.5, null, B);
    for (let c = 0; c < 3; c++) {
      assert.ok(
        Math.abs(withFg[c] - F[c]) <= 2,
        `expected withFg[${c}]=${withFg[c]} near ${F[c]}`,
      );
      assert.ok(
        Math.abs(withoutFg[c] - F[c]) <= 2,
        `expected withoutFg[${c}]=${withoutFg[c]} near ${F[c]}`,
      );
    }
  }
});

test("unmixPixel never explodes at extreme low alpha and falls back safely to local foreground", () => {
  const fg = [32, 38, 46];
  const bg = [245, 245, 245];
  for (const alpha of [0.001, 0.02, 0.08, 0.12]) {
    const noisyObs = [255, 210, 255];
    const res = unmixPixel(noisyObs, alpha, fg, bg);
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isFinite(res[c]), `channel ${c} must be finite`);
      assert.ok(res[c] >= 0 && res[c] <= 255, `channel ${c} out of range: ${res[c]}`);
      assert.ok(
        Math.abs(res[c] - fg[c]) <= 1,
        `extreme low alpha=${alpha} should trust fg=${fg[c]}, got ${res[c]}`,
      );
    }

    const resNoFg = unmixPixel(noisyObs, alpha, null, bg);
    for (let c = 0; c < 3; c++) {
      assert.ok(Number.isFinite(resNoFg[c]) && resNoFg[c] >= 0 && resNoFg[c] <= 255);
    }
  }
});

test("metallic highlight edge on white backdrop preserves bright highlight detail instead of darkening to body color", () => {
  const darkBody = [48, 52, 60];
  const highlight = [205, 212, 222];
  const whiteBg = [255, 255, 255];
  const a = 0.7;
  const obs = [
    Math.round(a * highlight[0] + (1 - a) * whiteBg[0]),
    Math.round(a * highlight[1] + (1 - a) * whiteBg[1]),
    Math.round(a * highlight[2] + (1 - a) * whiteBg[2]),
  ];

  // Pure function check
  const unmixed = unmixPixel(obs, a, darkBody, whiteBg);
  for (let c = 0; c < 3; c++) {
    assert.ok(
      Math.abs(unmixed[c] - highlight[c]) <= 6,
      `expected metallic highlight channel ${c} near ${highlight[c]}, got ${unmixed[c]}`,
    );
    assert.ok(
      unmixed[c] > 180,
      `metallic highlight must stay bright (>180), got ${unmixed}`,
    );
  }

  // Full 2D image check with opaque dark body next to a white-contaminated metallic edge
  // and an outer low-alpha white background pixel.
  const w = 5;
  const h = 3;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const setPx = (x, y, r, g, b, alphaByte) => {
    const i = (y * w + x) * 4;
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = alphaByte;
  };
  for (let y = 0; y < h; y++) {
    setPx(0, y, 255, 255, 255, 0);
    setPx(1, y, 255, 255, 255, 16); // low-alpha background sample
    setPx(2, y, obs[0], obs[1], obs[2], Math.round(a * 255)); // metallic highlight edge
    setPx(3, y, darkBody[0], darkBody[1], darkBody[2], 255); // opaque dark metal body
    setPx(4, y, darkBody[0], darkBody[1], darkBody[2], 255);
  }

  unmixForeground(rgba, w, h, 0.85);

  const edgeIdx = (1 * w + 2) * 4;
  const edge = [rgba[edgeIdx], rgba[edgeIdx + 1], rgba[edgeIdx + 2], rgba[edgeIdx + 3]];
  assert.ok(
    edge[0] > 190 && edge[1] > 195 && edge[2] > 205,
    `expected metallic highlight preserved bright, got ${edge}`,
  );
  assert.ok(
    edge[0] < obs[0] && edge[1] < obs[1] && edge[2] < obs[2],
    `expected white backdrop contamination reduced from ${obs}, got ${edge}`,
  );
  assert.equal(edge[3], Math.round(a * 255), "mid-high alpha must stay intact");
});

test("unmixForeground is symmetric across scan order and infers background when no low-alpha band exists", () => {
  const F = [40, 120, 200];
  const B = [250, 250, 250];
  const mix = [
    Math.round(0.5 * F[0] + 0.5 * B[0]),
    Math.round(0.5 * F[1] + 0.5 * B[1]),
    Math.round(0.5 * F[2] + 0.5 * B[2]),
  ];

  // Symmetric 5x1 strip: [transparent, edge, opaque, edge, transparent] (no low-alpha pixels)
  const rgba = new Uint8ClampedArray([
    0, 0, 0, 0,
    mix[0], mix[1], mix[2], 128,
    F[0], F[1], F[2], 255,
    mix[0], mix[1], mix[2], 128,
    0, 0, 0, 0,
  ]);
  applyDefringe(rgba, 5, 1, 1);

  const left = Array.from(rgba.slice(4, 8));
  const right = Array.from(rgba.slice(12, 16));
  assert.deepEqual(left, right, "left and right symmetric edges must match");
  for (let c = 0; c < 3; c++) {
    assert.ok(
      Math.abs(left[c] - F[c]) <= 4,
      `inferred-bg unmix should recover F[${c}]=${F[c]}, got ${left[c]}`,
    );
  }
  assert.deepEqual(Array.from(rgba.slice(0, 4)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(rgba.slice(8, 12)), [...F, 255]);
  assert.deepEqual(Array.from(rgba.slice(16, 20)), [0, 0, 0, 0]);
});

test("multi-pass foreground propagation and unbiased background unmixing clean wide 4px soft white halos", () => {
  const w = 16;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const alphas = [
    0, 0, 18, 60, 140, 210, 244, 255, 255, 255, 255, 255, 255, 255, 255, 255,
  ];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alphas[x];
      const af = a / 255;
      const i = (y * w + x) * 4;
      rgba[i] = Math.round(af * 26 + (1 - af) * 255);
      rgba[i + 1] = Math.round(af * 28 + (1 - af) * 255);
      rgba[i + 2] = Math.round(af * 32 + (1 - af) * 255);
      rgba[i + 3] = a;
    }
  }
  applyDefringe(rgba, w, h, 0.8);
  const row = 2;
  for (const x of [2, 3, 4, 5]) {
    const i = (row * w + x) * 4;
    assert.ok(
      rgba[i] - 26 <= 20,
      `expected 4px soft fringe at x=${x} (origA=${alphas[x]}) cleaned to <=46, got R=${rgba[i]}`,
    );
  }
});

test("white-backdrop dark-metal cutout placed on #253240 dark slate leaves <=15 luma halo with Template B defringe strength", () => {
  const w = 14;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const fg = [44, 46, 50];
  const whiteBg = [250, 250, 250];
  const slateBg = [37, 50, 64]; // #253240
  const bgL = 0.2126 * slateBg[0] + 0.7152 * slateBg[1] + 0.0722 * slateBg[2];
  const alphas = [0, 0, 16, 64, 140, 210, 255, 255, 255, 255, 255, 255, 255, 255];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alphas[x];
      const af = a / 255;
      const i = (y * w + x) * 4;
      rgba[i] = Math.round(af * fg[0] + (1 - af) * whiteBg[0]);
      rgba[i + 1] = Math.round(af * fg[1] + (1 - af) * whiteBg[1]);
      rgba[i + 2] = Math.round(af * fg[2] + (1 - af) * whiteBg[2]);
      rgba[i + 3] = a;
    }
  }

  applyDefringe(rgba, w, h, 0.68);
  const row = 2;
  let maxHalo = -Infinity;
  for (const x of [2, 3, 4, 5]) {
    const i = (row * w + x) * 4;
    const af = rgba[i + 3] / 255;
    const cr = af * rgba[i] + (1 - af) * slateBg[0];
    const cg = af * rgba[i + 1] + (1 - af) * slateBg[1];
    const cb = af * rgba[i + 2] + (1 - af) * slateBg[2];
    const lum = 0.2126 * cr + 0.7152 * cg + 0.0722 * cb;
    maxHalo = Math.max(maxHalo, lum - bgL);
  }
  assert.ok(
    maxHalo <= 15,
    `expected max border halo over #253240 <= 15 luma, got ${maxHalo.toFixed(1)}`,
  );
});

test("interior-seeded foreground propagation resists 1px BEN2 white-sweep dilation and clears sub-5% corner matte haze", () => {
  // Simulate BEN2 slightly over-expanding alpha>=235 by 1px onto white sweep (x=6 has a=242, rgb=245)
  // while interior opaque metal starts at x=7 (rgb=[44,46,50], a=255), plus empty corner haze (a=9) at x=0.
  const w = 14;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const fg = [44, 46, 50];
  const whiteBg = [248, 248, 248];
  const alphas = [9, 0, 12, 56, 136, 205, 242, 255, 255, 255, 255, 255, 255, 255];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alphas[x];
      const i = (y * w + x) * 4;
      if (x <= 6) {
        // White sweep bleed up through x=6 (1px dilated opaque boundary)
        rgba[i] = whiteBg[0];
        rgba[i + 1] = whiteBg[1];
        rgba[i + 2] = whiteBg[2];
      } else {
        rgba[i] = fg[0];
        rgba[i + 1] = fg[1];
        rgba[i + 2] = fg[2];
      }
      rgba[i + 3] = a;
    }
  }

  applyDefringe(rgba, w, h, 0.68);
  const row = 2;

  // Empty corner haze (a=9) must drop to 0 for Amazon #FFFFFF compliance
  assert.equal(rgba[(row * w + 0) * 4 + 3], 0, "residual corner matte haze must clear to alpha=0");

  // Opaque boundary pixel (x=6, a=242) must stay untouched (invariant)
  assert.equal(rgba[(row * w + 6) * 4 + 3], 242);

  // Semi-transparent fringe (x=4,5) must be purified toward interior dark metal (~44..50), NOT poisoned by white x=6!
  for (const x of [4, 5]) {
    const i = (row * w + x) * 4;
    assert.ok(
      rgba[i] < 110 && rgba[i + 1] < 110 && rgba[i + 2] < 110,
      `expected fringe x=${x} purified toward interior dark metal despite dilated x=6, got [${rgba[i]},${rgba[i + 1]},${rgba[i + 2]}]`,
    );
  }
});
