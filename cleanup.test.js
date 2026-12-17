import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCleanup,
  activeCleanup,
  cleanupSignature,
  applyCleanupFill,
  applyCleanupAlpha,
} from "./cleanup.js";

test("normalizeCleanup clamps crops, prevents over-crop, and sanitizes regions", () => {
  const empty = normalizeCleanup();
  assert.equal(activeCleanup(empty), false);
  assert.equal(cleanupSignature(empty), "");

  const clamped = normalizeCleanup({
    crop: { top: 0.7, bottom: 0.5, left: -1, right: 0.9 },
    regions: [
      null,
      { x: 0.8, y: 0.1, w: 0.5, h: 0.2, source: "ocr", label: "  OLD LOGO  " },
      { x: 0.1, y: 0.2, w: 0.3, h: 0.1, enabled: false },
    ],
  });
  assert.equal(clamped.crop.top, 0.7);
  assert.equal(clamped.crop.bottom, 0.2);
  assert.equal(clamped.crop.left, 0);
  assert.equal(clamped.crop.right, 0.8);
  assert.equal(clamped.regions.length, 2);
  assert.equal(clamped.regions[0].w, 0.2);
  assert.equal(clamped.regions[0].source, "ocr");
  assert.equal(clamped.regions[0].label, "OLD LOGO");
  assert.equal(clamped.regions[1].enabled, false);
  assert.equal(activeCleanup(clamped), true);
});

test("cleanupSignature ignores disabled regions and changes when active regions change", () => {
  const a = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, enabled: false }],
  });
  const b = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [],
  });
  const c = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, enabled: true }],
  });
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("applyCleanupFill and applyCleanupAlpha clear cropped and masked rectangles", () => {
  const filled = [];
  const cleared = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(...args) {
      filled.push(args);
    },
    clearRect(...args) {
      cleared.push(args);
    },
  };
  const cfg = {
    crop: { top: 0.2, bottom: 0, left: 0, right: 0 },
    regions: [
      { x: 0.8, y: 0.05, w: 0.15, h: 0.1, enabled: true, source: "box" },
      { x: 0.1, y: 0.5, w: 0.2, h: 0.1, enabled: false, source: "ocr" },
    ],
  };
  assert.equal(applyCleanupFill(ctx, 1000, 1000, cfg), true);
  assert.equal(applyCleanupAlpha(ctx, 1000, 1000, cfg), true);
  assert.equal(filled.length, 2);
  assert.equal(cleared.length, 2);
  assert.deepEqual(cleared[0], [0, 0, 1000, 200]);
  assert.deepEqual(cleared[1], [798, 48, 154, 104]);
});
