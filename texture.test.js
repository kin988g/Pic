import assert from "node:assert/strict";
import test from "node:test";
import { drawOCR, normalizeOCR } from "./ocr.js";
import { repairTexture } from "./texture.js";
function context(color) {
  return {
    getImageData(x, y, w, h) {
      assert.ok(x >= 0 && y >= 0 && x + w <= 96 && y + h <= 96);
      const data = new Uint8ClampedArray(4 * w * h);
      for (let i = 0; i < w * h; i++)
        data.set(color(x + (i % w), y + Math.floor(i / w)), 4 * i);
      return { data };
    },
    putImageData(patch, x, y) {
      this.output = { patch, x, y };
    },
    save() {},
    restore() {},
    fillRect(...rect) {
      this.rect = rect;
    },
  };
}
const repeat = (x, y) => [125 + (x % 4) * 12, 155 + (y % 5) * 14, 125, 255];
test("Horizontal and vertical repeated patterns are recovered without copying erased pixels", () => {
  for (const [w, h] of [
    [40, 10],
    [10, 40],
  ]) {
    const x = 48 - w / 2,
      y = 48 - h / 2;
    const ctx = context((a, b) =>
      a >= x && a < x + w && b >= y && b < y + h
        ? [0, 0, 0, 255]
        : repeat(a, b),
    );
    assert.equal(repairTexture(ctx, x, y, w, h, 96, []), true);
    assert.deepEqual(ctx.output, {
      x,
      y,
      patch: context(repeat).getImageData(x, y, w, h),
    });
  }
});
test("Do not copy text regions, transparent pixels, or an object inside matching borders", () => {
  const ctx = context(repeat);
  assert.equal(
    repairTexture(ctx, 25, 43, 40, 10, 96, [{ x: 0, y: 0, w: 1, h: 1 }]),
    false,
  );
  assert.equal(repairTexture(ctx, 0, 0, 20, 10, 96, []), false);
  for (const color of [
    [155, 155, 155, 0],
    [10, 10, 10, 255],
  ]) {
    const ctx = context((x, y) =>
      x === 40 && (y < 39 || y > 57) ? color : repeat(x, y),
    );
    assert.equal(repairTexture(ctx, 25, 43, 40, 10, 96, []), false);
    assert.equal(ctx.output, undefined);
  }
});
test("Texture is strictly opt-in, failure indicates a fallback to the chosen fill", () => {
  const row = {
    x: 0.25,
    y: 0.25,
    w: 0.5,
    h: 0.125,
    enabled: true,
    auto: false,
  };
  for (const texture of [undefined, "true", true]) {
    const ctx = context(() => [0, 0, 0, 0]);
    const rows = normalizeOCR([{ ...row, texture }]);
    assert.equal(drawOCR(ctx, 96, rows), texture === true);
    assert.deepEqual(ctx.rect, [22, 22, 52, 16]);
  }
});
