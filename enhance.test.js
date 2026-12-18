import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEnhance,
  activeEnhance,
  enhance,
  applyClarityAndSharpen,
} from "./enhance.js";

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
    clarity: 0,
    sharpen: 0,
  });
  assert.deepEqual(normalizeEnhance(s), s);

  // Clarity & sharpen clamp cleanly to 0..100 and invalid/legacy values stay 0
  assert.equal(activeEnhance({ clarity: 0, sharpen: 0 }), false);
  assert.equal(activeEnhance({ clarity: -15, sharpen: NaN }), false);
  assert.equal(activeEnhance({ clarity: 20 }), true);
  assert.equal(activeEnhance({ sharpen: 15 }), true);
  assert.deepEqual(
    normalizeEnhance({ clarity: 150, sharpen: -20 }),
    {
      auto: false,
      exposure: 0,
      temperature: 0,
      tint: 0,
      contrast: 0,
      shadows: 0,
      clarity: 100,
      sharpen: 0,
    },
  );
  enhance(null, { clarity: 0, sharpen: 0 });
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

test("applyClarityAndSharpen is a no-op when clarity and sharpen are <= 0", () => {
  const rgba = new Uint8ClampedArray([
    80, 120, 160, 255,
    140, 140, 140, 180,
    255, 255, 255, 0,
    30, 40, 50, 255,
  ]);
  const snapshot = new Uint8ClampedArray(rgba);
  applyClarityAndSharpen(rgba, 2, 2, 0, 0);
  assert.deepEqual(rgba, snapshot);
  applyClarityAndSharpen(rgba, 2, 2, -10, -5);
  assert.deepEqual(rgba, snapshot);
});

test("sharpen boosts crisp edge contrast while threshold suppresses tiny surface noise", () => {
  const w = 16;
  const h = 16;

  // 1) Crisp step edge: left half dark gray (70), right half bright gray (190)
  const edgeImg = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = x < 8 ? 70 : 190;
      edgeImg[i] = v;
      edgeImg[i + 1] = v;
      edgeImg[i + 2] = v;
      edgeImg[i + 3] = 255;
    }
  }
  applyClarityAndSharpen(edgeImg, w, h, 0, 80);
  const leftEdge = edgeImg[(8 * w + 7) * 4];
  const rightEdge = edgeImg[(8 * w + 8) * 4];
  assert.ok(
    leftEdge < 70 && rightEdge > 190,
    `expected sharpen to increase edge contrast (<70 and >190), got ${leftEdge} vs ${rightEdge}`,
  );
  assert.ok(
    rightEdge - leftEdge > 190 - 70 + 15,
    `expected substantial edge contrast boost, got diff=${rightEdge - leftEdge}`,
  );

  // 2) Smooth surface with small ±2 JPEG-like noise (below threshold = 6/255)
  const noisyImg = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const jitter = ((x + y) & 1) === 0 ? 2 : -2;
      const v = 128 + jitter;
      noisyImg[i] = v;
      noisyImg[i + 1] = v;
      noisyImg[i + 2] = v;
      noisyImg[i + 3] = 255;
    }
  }
  const noisyBefore = new Uint8ClampedArray(noisyImg);
  applyClarityAndSharpen(noisyImg, w, h, 0, 100);
  assert.deepEqual(
    noisyImg,
    noisyBefore,
    "small noise below 6/255 threshold must not be amplified by sharpen",
  );
});

test("clarity enhances midtone micro-contrast while preserving hue", () => {
  const w = 24;
  const h = 24;
  const rgba = new Uint8ClampedArray(w * h * 4);
  // Warm orange-tinted midtone background with a brighter central mechanical ridge
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inRidge = x >= 10 && x <= 13 && y >= 10 && y <= 13;
      const scale = inRidge ? 1.3 : 1.0;
      rgba[i] = Math.round(140 * scale);
      rgba[i + 1] = Math.round(90 * scale);
      rgba[i + 2] = Math.round(50 * scale);
      rgba[i + 3] = 255;
    }
  }
  const ridgeIdx = (11 * w + 11) * 4;
  const surroundIdx = (11 * w + 8) * 4;
  const beforeDiff = rgba[ridgeIdx] - rgba[surroundIdx];

  applyClarityAndSharpen(rgba, w, h, 80, 0);

  const afterDiff = rgba[ridgeIdx] - rgba[surroundIdx];
  assert.ok(
    afterDiff > beforeDiff + 8,
    `expected clarity to enhance local micro-contrast (${beforeDiff} -> ${afterDiff})`,
  );
  // Hue preservation: R:G:B ratio at ridge should remain close to 140:90:50
  const r = rgba[ridgeIdx];
  const g = rgba[ridgeIdx + 1];
  const b = rgba[ridgeIdx + 2];
  assert.ok(Math.abs(r / g - 140 / 90) < 0.06, `hue shifted in R/G: ${r}/${g}`);
  assert.ok(Math.abs(g / b - 90 / 50) < 0.08, `hue shifted in G/B: ${g}/${b}`);
});

test("alpha-weighted blur prevents transparent background bleed and preserves alpha channel exactly", () => {
  const w = 20;
  const h = 20;
  for (const bgRgb of [
    [255, 255, 255],
    [0, 0, 0],
    [255, 0, 255],
  ]) {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const inside = x >= 6 && x < 14 && y >= 6 && y < 14;
        if (inside) {
          rgba[i] = 110;
          rgba[i + 1] = 115;
          rgba[i + 2] = 120;
          rgba[i + 3] = 255;
        } else {
          rgba[i] = bgRgb[0];
          rgba[i + 1] = bgRgb[1];
          rgba[i + 2] = bgRgb[2];
          rgba[i + 3] = 0;
        }
      }
    }
    const snapshot = new Uint8ClampedArray(rgba);
    applyClarityAndSharpen(rgba, w, h, 100, 100);

    // Uniform opaque subject bordering any transparent background color must show ZERO halo bleed,
    // and transparent pixels + all alpha bytes must remain completely untouched.
    assert.deepEqual(
      rgba,
      snapshot,
      `transparent background ${bgRgb} bled into uniform subject edge`,
    );
  }

  // Semi-transparent edge pixels must also preserve alpha bytes identically
  const semi = new Uint8ClampedArray(12 * 12 * 4);
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) {
      const i = (y * 12 + x) * 4;
      semi[i] = x < 6 ? 60 : 180;
      semi[i + 1] = x < 6 ? 70 : 190;
      semi[i + 2] = x < 6 ? 80 : 200;
      semi[i + 3] = y === 0 ? 0 : y === 1 ? 96 : y === 2 ? 180 : 255;
    }
  }
  const alphasBefore = Array.from({ length: 144 }, (_, k) => semi[k * 4 + 3]);
  applyClarityAndSharpen(semi, 12, 12, 70, 70);
  const alphasAfter = Array.from({ length: 144 }, (_, k) => semi[k * 4 + 3]);
  assert.deepEqual(alphasAfter, alphasBefore);
});

test("enhance integrates clarity and sharpen end-to-end and handles large images efficiently", () => {
  const w = 512;
  const h = 512;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inSubject = x >= 64 && x < 448 && y >= 64 && y < 448;
      if (!inSubject) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        data[i + 3] = 0;
      } else {
        const stripe = ((x >> 4) + (y >> 4)) & 1 ? 165 : 95;
        data[i] = stripe;
        data[i + 1] = stripe - 5;
        data[i + 2] = stripe - 10;
        data[i + 3] = 255;
      }
    }
  }
  let putCalls = 0;
  const ctx = {
    canvas: { width: w, height: h },
    getImageData: () => ({ data }),
    putImageData: () => {
      putCalls++;
    },
  };
  const start = performance.now();
  enhance(ctx, { clarity: 50, sharpen: 60 });
  const elapsed = performance.now() - start;

  assert.equal(putCalls, 1);
  assert.ok(elapsed < 1500, `expected 512x512 clarity+sharpen to finish quickly, took ${elapsed.toFixed(1)}ms`);
  // Transparent outer border remains untouched
  assert.deepEqual(Array.from(data.slice(0, 4)), [255, 255, 255, 0]);
  // Alpha inside subject stays 255
  assert.equal(data[(256 * w + 256) * 4 + 3], 255);
});

test("applyClarityAndSharpen preserves saturated hue and avoids dark halo crush at high-contrast hard edges", () => {
  const w = 64;
  const h = 64;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (x < 32) {
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 20;
        rgba[i + 3] = 255;
      } else {
        rgba[i] = 250;
        rgba[i + 1] = 71;
        rgba[i + 2] = 60;
        rgba[i + 3] = 255;
      }
    }
  }
  applyClarityAndSharpen(rgba, w, h, 70, 70);
  const edgeRedG = rgba[(32 * w + 32) * 4 + 1];
  const edgeDarkR = rgba[(32 * w + 31) * 4];
  assert.ok(
    edgeRedG - 71 <= 8,
    `expected hue-preserving highlight lift on coral red (G drift <= 8), got G=${edgeRedG}`,
  );
  assert.ok(
    edgeDarkR >= 5,
    `expected anti-halo dark boundary preserved above dead black, got R=${edgeDarkR}`,
  );
});
