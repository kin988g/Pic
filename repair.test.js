import test from "node:test";
import assert from "node:assert/strict";
import { drawOCR, normalizeOCR } from "./ocr.js";
import { repairGradient } from "./repair.js";

const rgb = (x, y) => [3 * x + 2 * y, 200 - y, 160 - x, 255];
function mock(color = rgb) {
  return {
    getImageData(x, y, w, h) {
      assert.ok(x >= 0 && y >= 0 && x + w <= 32 && y + h <= 32);
      const patch = this.createImageData(w, h);
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++)
          patch.data.set(color(x + i, y + j), 4 * (w * j + i));
      return patch;
    },
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(4 * width * height) };
    },
    putImageData(patch, x, y) {
      this.output = { patch, x, y };
    },
    save() {},
    restore() {},
    fillRect(...rect) {
      this.rect = rect;
    },
    fillText(text) {
      this.text = text;
    },
  };
}
test("OCR repair reconstructs planar gradients before replacing text, limiting edits to the padded rectangle", () => {
  const row = {
    x: 0.25,
    y: 0.25,
    w: 0.5,
    h: 0.25,
    enabled: true,
    text: "{SKU}",
  };
  const ctx = mock((x, y) =>
    x >= 6 && x < 26 && y >= 6 && y < 18 ? [0, 0, 0, 255] : rgb(x, y),
  );
  drawOCR(ctx, 32, normalizeOCR([{ ...row, repair: true }]), () => "T01");
  assert.deepEqual(ctx.output, {
    x: 6,
    y: 6,
    patch: mock().getImageData(6, 6, 20, 12),
  });
  assert.equal(ctx.text, "T01");
  assert.equal(ctx.rect, undefined);
  for (const repair of [undefined, false, "true", 1]) {
    const original = mock();
    drawOCR(original, 32, normalizeOCR([{ ...row, repair }]), () => "T01");
    assert.deepEqual(original.rect, [6, 6, 20, 12]);
    assert.equal(original.output, undefined);
  }
});
test("repair handles frame margins and rejects ambiguous edges without writing", () => {
  for (const rect of [
    [0, 7, 32, 8],
    [4, 0, 8, 32],
  ]) {
    const ctx = mock();
    assert.ok(repairGradient(ctx, ...rect, 32));
    assert.deepEqual(ctx.output.patch, ctx.getImageData(...rect));
  }
  const ctx = mock();
  assert.equal(repairGradient(ctx, 0, 0, 12, 10, 32), false);
  for (const source of [
    (x, y) => [x > 15 ? 255 : 0, y, 0, 255],
    () => [80, 80, 80, 110],
  ]) {
    const ctx = mock(source);
    const fallback = drawOCR(
      ctx,
      32,
      normalizeOCR([
        {
          x: 0.25,
          y: 0.25,
          w: 0.5,
          h: 0.25,
          enabled: true,
          repair: true,
          auto: false,
          paper: "#aabbcc",
        },
      ]),
    );
    assert.equal(fallback, true);
    assert.deepEqual(ctx.rect, [6, 6, 20, 12]);
    assert.equal(ctx.fillStyle, "#aabbcc");
    assert.equal(ctx.output, undefined);
  }
});

test("repairGradient supports non-square rectangular images with separate imgW and imgH", () => {
  const imgW = 48;
  const imgH = 24;
  const grad = (x, y) => [20 + 3 * x, 220 - 4 * y, 100 + x + y, 255];
  const ctx = {
    getImageData(x, y, w, h) {
      assert.ok(x >= 0 && y >= 0 && x + w <= imgW && y + h <= imgH);
      const patch = this.createImageData(w, h);
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++)
          patch.data.set(grad(x + i, y + j), 4 * (w * j + i));
      return patch;
    },
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(4 * width * height) };
    },
    putImageData(patch, x, y) {
      this.output = { patch, x, y };
    },
  };
  assert.equal(repairGradient(ctx, 28, 6, 12, 10, imgW, imgH), true);
  assert.deepEqual(ctx.output.patch, ctx.getImageData(28, 6, 12, 10));
});
