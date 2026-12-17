import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEnhance, activeEnhance, enhance } from "./enhance.js";

function apply(input, settings) {
  const data = new Uint8ClampedArray(input);
  let written;
  enhance(
    {
      canvas: { width: data.length / 4, height: 1 },
      getImageData: () => ({ data }),
      putImageData: (image) => {
        written = image.data;
      },
    },
    settings,
  );
  return Array.from(written || data);
}
function gray(v, settings) {
  const [r, g, b, a] = apply([v, v, v, 255], settings);
  assert.equal(r, g);
  assert.equal(g, b);
  assert.equal(a, 255);
  return r;
}

test("neutral and legacy settings do not read canvas pixels", () => {
  for (const s of [
    undefined,
    null,
    {},
    { auto: "false", contrast: Infinity, shadows: "90", exposure: NaN },
  ]) {
    assert.equal(activeEnhance(s), false);
    enhance(null, s);
  }
  const s = normalizeEnhance({
    temperature: 111,
    exposure: 0.249,
    tint: -105,
    contrast: -115,
    shadows: 0.8,
    unknown: 2,
  });
  assert.deepEqual(s, {
    auto: false,
    temperature: 100,
    exposure: 0.25,
    tint: -100,
    contrast: -100,
    shadows: 1,
  });
  assert.deepEqual(normalizeEnhance(s), s);
});

test("auto fill is bounded, ignores transparent pixels and preserves alpha", () => {
  const dark = gray(95, { auto: true });
  assert.ok(dark > 95);
  assert.equal(dark, gray(95, { exposure: 0.35 }));
  assert.equal(gray(205, { auto: true }), 205);
  assert.deepEqual(apply([255, 255, 255, 0, 95, 95, 95, 180], { auto: true }), [
    255,
    255,
    255,
    0,
    dark,
    dark,
    dark,
    180,
  ]);
  assert.deepEqual(apply([0, 0, 230, 255], { auto: true }), [0, 0, 230, 255]);
});

test("manual exposure works in linear light and retains highlight detail", () => {
  assert.ok(Math.abs(gray(89, { exposure: 1 }) - 123) <= 1);
  assert.ok(gray(230, { exposure: 1 }) < gray(250, { exposure: 1 }));
  assert.ok(gray(100, { exposure: -1 }) < 100);
  assert.ok(gray(75, { shadows: 90 }) - 75 > gray(210, { shadows: 90 }) - 210);
  assert.ok(gray(75, { contrast: 60 }) < 75);
  assert.ok(gray(190, { contrast: 60 }) > 190);
});

test("temperature and tint adjust opponent channels", () => {
  const [r, g, b, a] = apply([105, 105, 105, 64], { temperature: 60 });
  assert.ok(r > g && g > b);
  assert.equal(a, 64);
  const [x, y, z] = apply([105, 105, 105, 255], { tint: 40 });
  assert.ok(x === z && y < x);
});

test("extreme controls never reverse the tone curve", () => {
  const ramp = Array.from({ length: 256 }, (_, v) => [v, v, v, 255]).flat();
  for (const contrast of [-100, 100])
    for (const shadows of [-100, 100])
      for (const exposure of [-2, 0, 2]) {
        const result = apply(ramp, {
          contrast,
          shadows,
          exposure,
          temperature: 100,
          tint: -100,
        });
        for (let i = 4; i < result.length; i++)
          assert.ok(result[i] >= result[i - 4]);
      }
});
