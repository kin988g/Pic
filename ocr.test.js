import { test } from "node:test";
import assert from "node:assert/strict";
import { drawOCR, normalizeOCR } from "./ocr.js";
test("OCR regions are opt-in and validated, expand a template at proportional coordinates", () => {
  const row = { x: 0.1, y: 0.2, w: 0.5, h: 0.1, text: "{SKU}", auto: false };
  const rows = normalizeOCR([
    null,
    row,
    { ...row, x: 0.9 },
    { ...row, enabled: true },
  ]);
  assert.equal(rows.length, 2);
  const calls = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(...v) {
      calls.push(v);
    },
    fillText(...v) {
      calls.push(v);
    },
  };
  drawOCR(ctx, 1000, rows, (x) => x.replace("{SKU}", "T02"));
  assert.deepEqual(calls, [
    [90, 190, 520, 120],
    ["T02", 350, 250, 520],
  ]);
});
