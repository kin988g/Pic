import test from "node:test";
import assert from "node:assert/strict";
import {
  boxIoU,
  extractDbNetBoxes,
  mergeTextDetections,
  prepareDbNetInput,
} from "./dbnet-codec.js";

test("prepareDbNetInput aligns dimensions to multiples of 32 within maxSide and applies ImageNet normalization", () => {
  const w = 100;
  const h = 50;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 0;
    rgba[i * 4 + 2] = 128;
    rgba[i * 4 + 3] = 255;
  }
  const prep = prepareDbNetInput(rgba, w, h, 960);
  assert.equal(prep.width % 32, 0);
  assert.equal(prep.height % 32, 0);
  assert.equal(prep.width, 96);
  assert.equal(prep.height, 64);
  assert.equal(prep.tensor.length, 3 * prep.width * prep.height);

  const plane = prep.width * prep.height;
  assert.ok(Math.abs(prep.tensor[0] - (1 - 0.485) / 0.229) < 1e-5);
  assert.ok(Math.abs(prep.tensor[plane] - (0 - 0.456) / 0.224) < 1e-5);
  assert.ok(Math.abs(prep.tensor[plane * 2] - (128 / 255 - 0.406) / 0.225) < 1e-5);

  // Large image gets scaled down so max edge <= maxSide (rounded to multiple of 32)
  const bigRgba = new Uint8ClampedArray(200 * 100 * 4);
  const capped = prepareDbNetInput(bigRgba, 200, 100, 128);
  assert.equal(capped.width, 128);
  assert.equal(capped.height, 64);
});

test("extractDbNetBoxes extracts multi-line text regions with unclip expansion and filters noise", () => {
  const w = 128;
  const h = 128;
  const prob = new Float32Array(w * h).fill(0.05);

  // Region 1: top banner text [20..80, 14..26] with high confidence 0.9
  for (let y = 14; y < 26; y++) {
    for (let x = 20; x < 80; x++) prob[y * w + x] = 0.9;
  }
  // Region 2: bottom watermark [60..112, 94..106] with confidence 0.85
  for (let y = 94; y < 106; y++) {
    for (let x = 60; x < 112; x++) prob[y * w + x] = 0.85;
  }
  // Noise 1: tiny 2x2 dot (below minArea)
  prob[50 * w + 50] = 0.95;
  prob[50 * w + 51] = 0.95;
  // Noise 2: low-confidence blob (0.35 < boxThresh 0.55)
  for (let y = 60; y < 70; y++) {
    for (let x = 10; x < 30; x++) prob[y * w + x] = 0.35;
  }

  const boxes = extractDbNetBoxes(prob, w, h);
  assert.equal(boxes.length, 2);

  // Unclip expands slightly beyond raw tight bounds [20/128..80/128]
  assert.ok(boxes[0].x < 20 / w);
  assert.ok(boxes[0].x + boxes[0].w > 80 / w);
  assert.ok(boxes[0].y < 14 / h);
  assert.ok(boxes[0].score > 0.85);

  assert.ok(boxes[1].y > 0.65);
  assert.ok(boxes[1].x > 0.4);

  // Also supports raw logit outputs via automatic sigmoid
  const logits = new Float32Array(w * h).fill(-4.0);
  for (let y = 30; y < 44; y++) {
    for (let x = 30; x < 90; x++) logits[y * w + x] = 3.5;
  }
  const logitBoxes = extractDbNetBoxes(logits, w, h);
  assert.equal(logitBoxes.length, 1);
  assert.ok(logitBoxes[0].score > 0.9);
});

test("mergeTextDetections preserves Tesseract labels, deduplicates overlapping DBNet boxes, and adds missed watermarks", () => {
  const tessRows = [
    {
      label: "CIKR",
      rotation: 0,
      x: 0.05,
      y: 0.04,
      w: 0.2,
      h: 0.08,
      enabled: false,
      text: "",
      ink: "#20283a",
      paper: "#ffffff",
      auto: true,
    },
  ];
  const dbBoxes = [
    // Overlaps existing "CIKR" box -> must be deduplicated so whitelist protection remains intact
    { x: 0.06, y: 0.045, w: 0.18, h: 0.075, score: 0.92 },
    // Tilted/artistic corner watermark missed by Tesseract -> must be added
    { x: 0.72, y: 0.78, w: 0.22, h: 0.1, score: 0.88 },
  ];

  assert.ok(boxIoU(tessRows[0], dbBoxes[0]) > 0.6);
  const merged = mergeTextDetections(tessRows, dbBoxes);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].label, "CIKR");
  assert.equal(merged[1].detector, "dbnet");
  assert.equal(merged[1].label, "[DBNet 文字]");
  assert.ok(Math.abs(merged[1].x - 0.72) < 1e-6);
});
