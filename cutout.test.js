import test from "node:test";
import assert from "node:assert/strict";
import { computeLetterbox, computeSidecarDims } from "./cutout.js";

test("computeLetterbox preserves aspect ratio without squashing non-square photos", () => {
  // Square image fills target cleanly
  assert.deepEqual(computeLetterbox(1200, 1200, 1024), {
    x: 0,
    y: 0,
    w: 1024,
    h: 1024,
  });

  // Landscape 16:9 letterboxes top/bottom symmetrically
  const land = computeLetterbox(1920, 1080, 1024);
  assert.equal(land.w, 1024);
  assert.equal(land.h, 576);
  assert.equal(land.x, 0);
  assert.equal(land.y, 224);
  assert.ok(Math.abs(land.w / land.h - 1920 / 1080) < 0.005);

  // Portrait 3:4 letterboxes left/right symmetrically
  const port = computeLetterbox(1500, 2000, 1024);
  assert.equal(port.h, 1024);
  assert.equal(port.w, 768);
  assert.equal(port.y, 0);
  assert.equal(port.x, 128);
  assert.ok(Math.abs(port.w / port.h - 1500 / 2000) < 0.005);
});

test("computeSidecarDims keeps full native pixels up to 2560px and preserves aspect ratio for 48MP DSLR", () => {
  // Typical product photos go 1:1 lossless to RTX 3090
  assert.deepEqual(computeSidecarDims(1600, 1200), { width: 1600, height: 1200 });
  assert.deepEqual(computeSidecarDims(2048, 1536), { width: 2048, height: 1536 });

  // Huge 8000x6000 photo caps longest edge at 2560 while preserving exact 4:3 ratio
  const dslr = computeSidecarDims(8000, 6000, 2560);
  assert.equal(dslr.width, 2560);
  assert.equal(dslr.height, 1920);
  assert.ok(Math.abs(dslr.width / dslr.height - 4 / 3) < 0.002);

  // Portrait 3000x4000 caps height at 2560
  const tall = computeSidecarDims(3000, 4000, 2560);
  assert.equal(tall.height, 2560);
  assert.equal(tall.width, 1920);
});
