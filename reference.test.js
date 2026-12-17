import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEnhance,
  activeEnhance,
  enhance,
  neutralBorder,
  referenceEV,
} from "./enhance.js";

function backdrop(rgba) {
  const data = new Uint8ClampedArray(64 * 64 * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return data;
}
test("Reference settings reject malformed and clipped colors and suppress auto fill", () => {
  for (const reference of [
    null,
    "bad",
    [200, 200],
    new Array(3),
    [255, 255, 255],
    [96, 142, 205],
    [200, 201, NaN],
  ]) {
    assert.equal(activeEnhance({ reference }), false);
  }
  const reference = [184, 179, 180];
  const s = normalizeEnhance({ auto: true, reference });
  reference[0] = 0;
  assert.equal(s.auto, false);
  assert.deepEqual(s.reference, [184, 179, 180]);
  assert.deepEqual(normalizeEnhance(s), s);
});

test("Sampling ignores colored toys and requires agreement across all four sides", () => {
  const image = backdrop([200, 196, 190, 255]);
  for (let y = 6; y < 58; y++)
    for (let x = 6; x < 58; x++) image.set([255, 0, 0, 255], 4 * (y * 64 + x));
  assert.deepEqual(neutralBorder(image, 64), [200, 196, 190]);
  for (let i = 0; i < 5 * 64; i++) image.set([170, 170, 170, 255], 4 * i);
  assert.equal(neutralBorder(image, 64), undefined);
  for (const rgba of [
    [199, 199, 199, 128],
    [255, 255, 255, 255],
    [230, 188, 181, 255],
  ]) {
    assert.equal(neutralBorder(backdrop(rgba), 64), undefined);
  }
});
test("EV correction handles modest channel differences and skips unsafe corrections", () => {
  const reference = [185, 185, 185];
  const [r, g, b] = referenceEV(reference, [175, 180, 190]);
  assert.ok(r > g && g > 0 && b < 0);
  assert.equal(referenceEV(reference, [120, 120, 120]), undefined);
  assert.equal(referenceEV([190, 180, 170], [175, 180, 190]), undefined);
  assert.match(enhance(null, { reference }, undefined), /跳过/);
});

test("Reference from original photo adjusts masked RGB while preserving opacity", (t) => {
  const src = backdrop([175, 180, 190, 255]);
  t.after(() => {
    delete globalThis.document;
  });
  const image = { width: 640, height: 400 };
  globalThis.document = {
    createElement: () => ({
      getContext: () => ({
        drawImage: (im) => assert.equal(im, image),
        getImageData: () => ({ data: src }),
      }),
    }),
  };
  const data = new Uint8ClampedArray([175, 180, 190, 128, 121, 100, 99, 0]);
  const ctx = {
    canvas: { width: 2, height: 1 },
    getImageData: () => ({ data }),
    putImageData: () => {},
  };
  const reference = [185, 185, 185];
  assert.equal(enhance(ctx, { reference }, image), undefined);
  assert.deepEqual(Array.from(data), [185, 185, 185, 128, 121, 100, 99, 0]);
  src.fill(255);
  assert.match(enhance(ctx, { reference, exposure: 0.2 }, image), /跳过/);
  assert.ok(data[0] > 185);
});
