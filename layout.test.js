import test from "node:test";
import assert from "node:assert/strict";
import { computeSafeSubjectBox } from "./layout.js";
import { measureTopContentBottom } from "./layers.js";

test("measureTopContentBottom measures upper text/shape/table and shifts up when table hides empty rows", () => {
  const s = 1024;
  const tableLayer = {
    type: "table",
    visible: true,
    x: 0.5,
    y: 276 / 1024,
    width: 0.875,
    rowHeight: 64 / 1024,
    hideEmpty: true,
    rows: [
      "Material | {材质}",
      "Weight | {重量}",
      "Size | {尺寸}",
      "Package | {包装}",
    ].join("\n"),
  };

  const fullData = { 材质: "PA66", 重量: "45g", 尺寸: "68mm", 包装: "1 pc" };
  const sparseData = { 材质: "PA66", 重量: "", 尺寸: "68mm", 包装: "  " };
  const expandFrom = (data) => (str) =>
    str.replace(/\{([^{}]+)\}/g, (_, k) => (Object.hasOwn(data, k) ? data[k] : ""));

  const headerLayers = [
    {
      type: "shape",
      x: 112 / 1024,
      y: 48.5 / 1024,
      width: 96 / 1024,
      height: 9 / 1024,
    },
    {
      type: "text",
      text: "Materials",
      x: 0.39,
      y: 95 / 1024,
      width: 0.66,
      font: 72 / 1024,
    },
    tableLayer,
  ];

  const bottom4Rows = measureTopContentBottom(
    s,
    headerLayers,
    expandFrom(fullData),
  );
  const bottom2Rows = measureTopContentBottom(
    s,
    headerLayers,
    expandFrom(sparseData),
  );

  // 4 rows: y=276, height=4*64 + 2 = 258 -> bottom = 276 + 129 = 405
  assert.equal(Math.round(bottom4Rows), 405);
  // 2 rows hidden: height=2*64 + 2 = 130 -> bottom = 276 + 65 = 341 (64px higher)
  assert.equal(Math.round(bottom2Rows), 341);
  assert.ok(bottom2Rows < bottom4Rows - 60);
});

test("measureTopContentBottom ignores hidden, lower-half, image layers, and includes top header title", () => {
  const s = 1000;
  const bottom = measureTopContentBottom(
    s,
    [
      { type: "shape", visible: false, y: 0.3, height: 0.2 },
      { type: "shape", opacity: 0, y: 0.3, height: 0.2 },
      { type: "shape", y: 0.7, height: 0.1 }, // lower half (y >= 0.6)
      { type: "shape", y: 0.5, height: 0.6 }, // bottom = 0.8 >= 0.75
      {
        type: "image",
        y: 0.3,
        height: 0.2,
        src: "data:image/png;base64,iVBORw0KGgo=",
      },
      { type: "shape", y: 0.1, height: 0.04 }, // bottom = 120
    ],
    (str) => str,
  );
  assert.equal(Math.round(bottom), 120);

  // Top header title pushes occupiedBottom down when taller than layers
  const withHeader = measureTopContentBottom(
    s,
    [{ type: "shape", y: 0.05, height: 0.02 }],
    (str) => str,
    {
      header: { text: "Top Spec Header", font: 6, pos: "顶部", cover: true },
    },
  );
  assert.ok(withHeader > 150 && withHeader < 300);

  // Bottom title is ignored
  const withBottomTitle = measureTopContentBottom(
    s,
    [],
    (str) => str,
    {
      header: { text: "Footer", font: 6, pos: "底部", cover: false },
    },
  );
  assert.equal(withBottomTitle, 0);
});

test("computeSafeSubjectBox compresses subject under tall table and guarantees rect.y >= occupiedBottom + gap", () => {
  const s = 1024;
  const gap = s * 0.032;
  const occupiedBottom = 469; // e.g. 6-row table

  // Square subject requesting 75% scale (768px) cannot fit in ~471px safe area -> must shrink
  const rect = computeSafeSubjectBox(s, 1000, 1000, 0.75, [0, 0], occupiedBottom);
  assert.equal(rect.fitted, true);
  assert.ok(
    rect.y >= occupiedBottom + gap - 1e-6,
    `expected rect.y (${rect.y}) >= occupiedBottom + gap (${occupiedBottom + gap})`,
  );
  assert.ok(
    rect.y + rect.height <= s * 0.95 + 1e-6,
    `expected bottom (${rect.y + rect.height}) <= bottomBound (${s * 0.95})`,
  );
  assert.ok(rect.height < s * 0.75);
  assert.equal(Math.round(rect.width), Math.round(rect.height));
});

test("computeSafeSubjectBox never enlarges past scaleFrac, centers vertically, and applies drag offset", () => {
  const s = 1000;
  const occupiedBottom = 300;
  const gap = s * 0.032;
  // Wide flat part: 1000x300 at scaleFrac=0.6 -> base size 600x180, easily fits inside [332, 950]
  const rect = computeSafeSubjectBox(s, 1000, 300, 0.6, [0, 0], occupiedBottom);
  assert.equal(rect.width, 600);
  assert.equal(rect.height, 180);
  assert.equal(rect.x, 200);
  const expectedCenterY = (332 + 950) / 2;
  assert.ok(Math.abs(rect.y + rect.height / 2 - expectedCenterY) < 1e-6);
  assert.ok(rect.y >= occupiedBottom + gap);

  // User drag offset shifts cleanly relative to safe center
  const shifted = computeSafeSubjectBox(
    s,
    1000,
    300,
    0.6,
    [0.05, -0.02],
    occupiedBottom,
  );
  assert.ok(Math.abs(shifted.x - (rect.x + 50)) < 1e-6);
  assert.ok(Math.abs(shifted.y - (rect.y - 20)) < 1e-6);

  // When occupiedBottom <= 0, falls back to standard canvas centering
  const fallback = computeSafeSubjectBox(s, 1000, 500, 0.8, [0.02, 0.03], 0);
  assert.equal(fallback.fitted, false);
  assert.equal(fallback.width, 800);
  assert.equal(fallback.height, 400);
  assert.equal(fallback.x, 120);
  assert.equal(fallback.y, 330);
});
