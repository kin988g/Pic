import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeDeskew,
  estimateDeskewAngle,
  applyDeskewCanvas,
} from "./deskew.js";

function rasterizeRotatedRect(width, height, rectW, rectH, angleDeg) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hw = rectW / 2;
  const hh = rectH / 2;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      // Inverse rotate point by -angleDeg to test membership in axis-aligned rect
      const lx = dx * cos + dy * sin;
      const ly = -dx * sin + dy * cos;
      if (Math.abs(lx) <= hw && Math.abs(ly) <= hh) {
        const i = (y * width + x) * 4;
        rgba[i] = 40;
        rgba[i + 1] = 45;
        rgba[i + 2] = 55;
        rgba[i + 3] = 255;
      }
    }
  }
  return rgba;
}

function rasterizeCircle(width, height, radius) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const cx = width / 2;
  const cy = height / 2;
  const r2 = radius * radius;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) {
        const i = (y * width + x) * 4;
        rgba[i] = 80;
        rgba[i + 1] = 80;
        rgba[i + 2] = 80;
        rgba[i + 3] = 255;
      }
    }
  }
  return rgba;
}

test("normalizeDeskew applies defaults and clamps/sanitizes boundaries", () => {
  assert.deepEqual(normalizeDeskew(), {
    enabled: false,
    maxAngle: 20,
    snap: "auto",
  });
  assert.deepEqual(normalizeDeskew(null), {
    enabled: false,
    maxAngle: 20,
    snap: "auto",
  });
  assert.deepEqual(
    normalizeDeskew({ enabled: true, maxAngle: 0, snap: "horizontal" }),
    { enabled: true, maxAngle: 1, snap: "horizontal" },
  );
  assert.deepEqual(
    normalizeDeskew({ enabled: 1, maxAngle: 99, snap: "vertical" }),
    { enabled: false, maxAngle: 45, snap: "vertical" },
  );
  assert.deepEqual(
    normalizeDeskew({ enabled: true, maxAngle: NaN, snap: "diagonal" }),
    { enabled: true, maxAngle: 20, snap: "auto" },
  );
  assert.deepEqual(
    normalizeDeskew({ enabled: true, maxAngle: 14.6, snap: "auto" }),
    { enabled: true, maxAngle: 15, snap: "auto" },
  );
});

test("estimateDeskewAngle detects +12° tilted bar back to -12° ± 1°", () => {
  const rgba = rasterizeRotatedRect(240, 240, 150, 30, 12);
  const res = estimateDeskewAngle(rgba, 240, 240, { maxAngle: 20, snap: "auto" });
  assert.equal(res.reason, "ok");
  assert.ok(res.confidence > 0);
  assert.ok(
    Math.abs(res.angle - -12) <= 1,
    `expected angle near -12°, got ${res.angle}°`,
  );

  // Also test opposite tilt (-10° -> +10° ± 1°)
  const rgbaNeg = rasterizeRotatedRect(240, 240, 150, 30, -10);
  const resNeg = estimateDeskewAngle(rgbaNeg, 240, 240, { maxAngle: 20 });
  assert.equal(resNeg.reason, "ok");
  assert.ok(
    Math.abs(resNeg.angle - 10) <= 1,
    `expected angle near +10°, got ${resNeg.angle}°`,
  );
});

test("estimateDeskewAngle rejects isotropic shapes (square, circle) and sparse pixels", () => {
  const square = rasterizeRotatedRect(200, 200, 90, 90, 15);
  const sqRes = estimateDeskewAngle(square, 200, 200);
  assert.equal(sqRes.angle, 0);
  assert.equal(sqRes.confidence, 0);
  assert.equal(sqRes.reason, "isotropic");

  const circle = rasterizeCircle(200, 200, 55);
  const cirRes = estimateDeskewAngle(circle, 200, 200);
  assert.equal(cirRes.angle, 0);
  assert.equal(cirRes.confidence, 0);
  assert.equal(cirRes.reason, "isotropic");

  const empty = new Uint8ClampedArray(64 * 64 * 4);
  const emptyRes = estimateDeskewAngle(empty, 64, 64);
  assert.equal(emptyRes.angle, 0);
  assert.equal(emptyRes.confidence, 0);
  assert.equal(emptyRes.reason, "isotropic");
});

test("estimateDeskewAngle returns 0° when tilt exceeds maxAngle or is already aligned", () => {
  // 45° diagonal composition should never be forced straight with default maxAngle=20
  const diag = rasterizeRotatedRect(240, 240, 150, 28, 45);
  const diagRes = estimateDeskewAngle(diag, 240, 240, { maxAngle: 20 });
  assert.equal(diagRes.angle, 0);
  assert.equal(diagRes.reason, "exceeds-max-angle");

  // 26° tilt exceeds maxAngle=20, but succeeds if maxAngle=30
  const steep = rasterizeRotatedRect(240, 240, 150, 28, 26);
  assert.equal(
    estimateDeskewAngle(steep, 240, 240, { maxAngle: 20 }).angle,
    0,
  );
  const allowed = estimateDeskewAngle(steep, 240, 240, { maxAngle: 30 });
  assert.equal(allowed.reason, "ok");
  assert.ok(Math.abs(allowed.angle - -26) <= 1);

  // Nearly straight bar (0.3° < 0.8° deadband) returns 0
  const straight = rasterizeRotatedRect(240, 240, 150, 28, 0.3);
  const straightRes = estimateDeskewAngle(straight, 240, 240);
  assert.equal(straightRes.angle, 0);
  assert.equal(straightRes.reason, "aligned");
});

test("estimateDeskewAngle honors snap horizontal and vertical modes", () => {
  // Horizontal-ish bar tilted +12°
  const horiz = rasterizeRotatedRect(240, 240, 150, 28, 12);
  const hMode = estimateDeskewAngle(horiz, 240, 240, {
    snap: "horizontal",
    maxAngle: 20,
  });
  assert.ok(Math.abs(hMode.angle - -12) <= 1);

  // Same horizontal bar under snap: "vertical" would require +78° (> maxAngle) -> 0
  const vOnHoriz = estimateDeskewAngle(horiz, 240, 240, {
    snap: "vertical",
    maxAngle: 20,
  });
  assert.equal(vOnHoriz.angle, 0);
  assert.equal(vOnHoriz.reason, "exceeds-max-angle");

  // Vertical-ish bar tilted 82° (8° CCW from vertical) -> +8° rotation snaps to 90°
  const vert = rasterizeRotatedRect(240, 240, 150, 28, 82);
  const vMode = estimateDeskewAngle(vert, 240, 240, {
    snap: "vertical",
    maxAngle: 20,
  });
  assert.equal(vMode.reason, "ok");
  assert.ok(
    Math.abs(vMode.angle - 8) <= 1,
    `expected angle near +8°, got ${vMode.angle}°`,
  );

  // Auto mode also snaps near-vertical bar to vertical (+8°)
  const autoVert = estimateDeskewAngle(vert, 240, 240, {
    snap: "auto",
    maxAngle: 20,
  });
  assert.ok(Math.abs(autoVert.angle - 8) <= 1);

  // Horizontal mode rejects near-vertical bar (needs -82° > maxAngle)
  const hOnVert = estimateDeskewAngle(vert, 240, 240, {
    snap: "horizontal",
    maxAngle: 20,
  });
  assert.equal(hOnVert.angle, 0);
});

test("estimateDeskewAngle downsamples large buffers accurately", () => {
  const rgba = rasterizeRotatedRect(700, 700, 420, 80, 12);
  const res = estimateDeskewAngle(rgba, 700, 700, { maxAngle: 20 });
  assert.equal(res.reason, "ok");
  assert.ok(
    Math.abs(res.angle - -12) <= 1,
    `expected angle near -12° on 700x700 buffer, got ${res.angle}°`,
  );
});

test("applyDeskewCanvas allocates rotated bounding box with high-quality smoothing", () => {
  const src = { width: 200, height: 100 };
  assert.equal(applyDeskewCanvas(src, 0), src);
  assert.equal(applyDeskewCanvas(src, 0.01), src);

  const ops = [];
  const fakeCtx = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: "low",
    translate(x, y) {
      ops.push(["translate", x, y]);
    },
    rotate(rad) {
      ops.push(["rotate", rad]);
    },
    drawImage(img, x, y) {
      ops.push(["drawImage", img, x, y]);
    },
  };
  const out = applyDeskewCanvas(src, -12, () => ({
    width: 0,
    height: 0,
    getContext: () => fakeCtx,
  }));

  const rad = (-12 * Math.PI) / 180;
  const expectedW = Math.ceil(
    200 * Math.abs(Math.cos(rad)) + 100 * Math.abs(Math.sin(rad)),
  );
  const expectedH = Math.ceil(
    200 * Math.abs(Math.sin(rad)) + 100 * Math.abs(Math.cos(rad)),
  );
  assert.equal(out.width, expectedW);
  assert.equal(out.height, expectedH);
  assert.equal(fakeCtx.imageSmoothingEnabled, true);
  assert.equal(fakeCtx.imageSmoothingQuality, "high");
  assert.deepEqual(ops[0], ["translate", expectedW / 2, expectedH / 2]);
  assert.ok(Math.abs(ops[1][1] - rad) < 1e-12);
  assert.deepEqual(ops[2], ["drawImage", src, -100, -50]);
});

test("estimateDeskewAngle locks onto primary part when small detached O-rings exist and skips equal multi-part kits", () => {
  const w = 200;
  const h = 200;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const rad = (14 * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - 90;
      const dy = y - 100;
      const rx = dx * c + dy * s;
      const ry = -dx * s + dy * c;
      const inBar = Math.abs(rx) <= 55 && Math.abs(ry) <= 10;
      const inRing1 = Math.hypot(x - 165, y - 40) <= 9;
      const inRing2 = Math.hypot(x - 170, y - 62) <= 9;
      if (inBar || inRing1 || inRing2) {
        const i = (y * w + x) * 4;
        rgba[i] = rgba[i + 1] = rgba[i + 2] = 80;
        rgba[i + 3] = 255;
      }
    }
  }
  const withAccessories = estimateDeskewAngle(rgba, w, h, {
    enabled: true,
    maxAngle: 25,
  });
  assert.equal(withAccessories.reason, "ok");
  assert.ok(
    Math.abs(withAccessories.angle - -14) <= 1.0,
    `expected primary bar deskew near -14°, got ${withAccessories.angle}°`,
  );

  // Three equal-sized detached parts laid out horizontally -> skip deskew safely
  const kit = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inPart =
        (x >= 20 && x <= 55 && y >= 70 && y <= 130) ||
        (x >= 80 && x <= 115 && y >= 70 && y <= 130) ||
        (x >= 140 && x <= 175 && y >= 70 && y <= 130);
      if (inPart) {
        const i = (y * w + x) * 4;
        kit[i] = kit[i + 1] = kit[i + 2] = 90;
        kit[i + 3] = 255;
      }
    }
  }
  const kitRes = estimateDeskewAngle(kit, w, h, { enabled: true });
  assert.equal(kitRes.reason, "multi-part");
  assert.equal(kitRes.angle, 0);
});
