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
import { dictionaryRows } from "./ocr.js";
test("词典只匹配整行，保护型号和单位", () => {
  const rows = ["1/18", "MODEL", "18 mm"].map((label) => ({
    label,
    x: 0,
    y: 0,
    w: 1,
    h: 1,
  }));
  const result = dictionaryRows(rows, [
    ["18", ""],
    ["model", "{SKU}"],
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].text, "{SKU}");
});
