import assert from "node:assert/strict";
import test from "node:test";
import { refineEdges, sanitizeCutoutAlpha } from "./edge.js";

function strip(center, fg = 10, bg = 240, opacity = 255) {
  const matte = new Uint8ClampedArray(36),
    rgba = new Uint8ClampedArray(36);
  for (let i = 0; i < 9; i++) {
    const x = i % 3;
    const color = [fg, center, bg][x];
    rgba.set([color, color, color, x === 1 ? opacity : 255], i * 4);
    matte[i * 4 + 3] = [255, 128, 0][x];
  }
  const source = rgba.slice();
  refineEdges({ rgba, matte, width: 3, height: 3, rx: 1, ry: 1 });
  assert.deepEqual(rgba, source);
  for (let y = 0; y < 3; y++) {
    assert.equal(matte[y * 12 + 3], 255);
    assert.equal(matte[y * 12 + 11], 0);
  }
  return matte[19];
}

test("Refinement follows a strong edge and preserves partial coverage", () => {
  assert.ok(strip(10) > 224);
  assert.ok(strip(240) < 32);
  assert.ok(Math.abs(strip(125) - 128) <= 1);
});
test("Low contrast, unmatched colors and transparent pixels keep the original estimate", () => {
  assert.equal(strip(210, 210, 220), 128);
  assert.equal(strip(20, 100, 200), 128);
  assert.equal(strip(10, 10, 240, 125), 128);
});

test("sanitizeCutoutAlpha removes Swin corner spikes while preserving real edge-touching products", () => {
  const w = 128;
  const h = 128;
  const alpha = new Uint8ClampedArray(w * h);
  // Real product touching bottom border (40x30 = 1200 px >> maxIslandArea)
  for (let y = 98; y < 128; y++) {
    for (let x = 44; x < 84; x++) alpha[y * w + x] = 255;
  }
  // Tiny Swin window corner spike at (0,0)-(2,2) with alpha 88
  for (let y = 0; y < 3; y++) {
    for (let x = 0; x < 3; x++) alpha[y * w + x] = 88;
  }
  // Ultra-faint stray haze in empty background
  alpha[10 * w + 10] = 3;

  sanitizeCutoutAlpha(alpha, w, h);

  assert.equal(alpha[0], 0, "corner spike should be cleared");
  assert.equal(alpha[1 * w + 1], 0, "corner spike interior should be cleared");
  assert.equal(alpha[10 * w + 10], 0, "ultra-faint haze should be cleared");
  assert.equal(alpha[127 * w + 64], 255, "real product touching bottom border must stay opaque");
});

test("sanitizeCutoutAlpha seals interior silkscreen dips while preserving outer AA, true holes, and large translucent panes", () => {
  const w = 128;
  const h = 128;
  const alpha = new Uint8ClampedArray(w * h);
  // Solid product body (20..108, 20..108) with 1px antialiased outer border
  for (let y = 20; y < 108; y++) {
    for (let x = 20; x < 108; x++) {
      const isOuterAA = y === 20 || y === 107 || x === 20 || x === 107;
      alpha[y * w + x] = isOuterAA ? 170 : 255;
    }
  }
  // Simulated white CIKR silkscreen alpha dip inside solid metal (4px stroke at alpha=196)
  for (let y = 38; y < 44; y++) {
    for (let x = 36; x < 54; x++) alpha[y * w + x] = 196;
  }
  // Real interior O-ring hole at (76..92, 68..84) with alpha=0 center and 1px AA rim at 180
  for (let y = 68; y < 84; y++) {
    for (let x = 76; x < 92; x++) {
      const isRim = y === 68 || y === 83 || x === 76 || x === 91;
      alpha[y * w + x] = isRim ? 180 : 0;
    }
  }
  // Large translucent glass window far from solid (>9px away): separate 32x32 translucent pane
  for (let y = 24; y < 56; y++) {
    for (let x = 70; x < 102; x++) alpha[y * w + x] = 165;
  }

  sanitizeCutoutAlpha(alpha, w, h);

  assert.equal(alpha[40 * w + 44], 255, "interior silkscreen dip must be sealed to 255");
  assert.equal(alpha[20 * w + 50], 170, "outer antialiased edge must remain untouched");
  assert.equal(alpha[75 * w + 84], 0, "true interior hole must remain transparent");
  assert.equal(alpha[68 * w + 84], 180, "true hole inner AA rim must remain untouched");
  assert.equal(alpha[40 * w + 86], 165, "large translucent center far from solid must remain translucent");
});
