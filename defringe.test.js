import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDefringe, applyDefringe, drawBacklight } from "./defringe.js";

test("normalizeDefringe defaults to zero and clamps invalid or out-of-range values", () => {
  assert.deepEqual(normalizeDefringe(), { strength: 0, halo: 0 });
  assert.deepEqual(normalizeDefringe(null), { strength: 0, halo: 0 });
  assert.deepEqual(
    normalizeDefringe({ strength: -0.5, halo: 2.4 }),
    { strength: 0, halo: 1 },
  );
  assert.deepEqual(
    normalizeDefringe({ strength: NaN, halo: "0.5" }),
    { strength: 0, halo: 0 },
  );
  assert.deepEqual(
    normalizeDefringe({ strength: 0.45, halo: 0.4 }),
    { strength: 0.45, halo: 0.4 },
  );
});

test("applyDefringe skips modification when strength <= 0", () => {
  const rgba = new Uint8ClampedArray([
    240, 240, 240, 128,
    20, 25, 30, 255,
  ]);
  const snapshot = new Uint8ClampedArray(rgba);
  applyDefringe(rgba, 2, 1, 0);
  assert.deepEqual(rgba, snapshot);
  applyDefringe(rgba, 2, 1, -0.5);
  assert.deepEqual(rgba, snapshot);
});

test("applyDefringe pulls white-contaminated semi-transparent edges toward dark foreground while preserving opaque and transparent pixels", () => {
  // 5x5 grid:
  // (2,2) is opaque dark subject (20, 24, 30, 255)
  // (2,1) is opaque near-threshold subject (22, 26, 32, 235)
  // (1,2) is 3x3 semi-transparent white-fringed edge (240, 240, 240, 128)
  // (0,2) is 5x5 outer-ring low-alpha fringed noise (245, 245, 245, 20)
  // (4,4) is fully transparent pixel (250, 250, 250, 0)
  const w = 5;
  const h = 5;
  const rgba = new Uint8ClampedArray(w * h * 4);
  const setPx = (x, y, r, g, b, a) => {
    const i = (y * w + x) * 4;
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  };
  const getPx = (x, y) => {
    const i = (y * w + x) * 4;
    return [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
  };

  setPx(2, 2, 20, 24, 30, 255);
  setPx(2, 1, 22, 26, 32, 235);
  setPx(1, 2, 240, 240, 240, 128);
  setPx(0, 2, 245, 245, 245, 20);
  setPx(4, 4, 250, 250, 250, 0);

  applyDefringe(rgba, w, h, 0.8);

  // Opaque pixels (alpha >= 235) must remain completely untouched
  assert.deepEqual(getPx(2, 2), [20, 24, 30, 255]);
  assert.deepEqual(getPx(2, 1), [22, 26, 32, 235]);

  // Fully transparent pixels (alpha === 0) must remain completely untouched
  assert.deepEqual(getPx(4, 4), [250, 250, 250, 0]);

  // 3x3 semi-transparent edge should be heavily purified toward dark foreground (~20..32)
  const edge3 = getPx(1, 2);
  assert.ok(edge3[0] < 90 && edge3[1] < 90 && edge3[2] < 90, `expected dark purified RGB, got ${edge3}`);
  assert.equal(edge3[3], 128, "normal anti-aliased alpha should be preserved");

  // 5x5 outer low-alpha fringe should be both color-purified and gently choked
  const edge5 = getPx(0, 2);
  assert.ok(edge5[0] < 80 && edge5[1] < 80 && edge5[2] < 80, `expected outer edge color purified, got ${edge5}`);
  assert.ok(edge5[3] < 20 && edge5[3] > 0, `expected low-alpha edge gently choked, got alpha=${edge5[3]}`);
});

test("drawBacklight skips when halo <= 0 and paints a soft cool radial halo when halo > 0", () => {
  let gradientCalls = 0;
  let fillRectCalls = 0;
  const stops = [];
  const rects = [];
  const ctx = {
    saved: 0,
    restored: 0,
    save() {
      this.saved++;
    },
    restore() {
      this.restored++;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      gradientCalls++;
      this.gradArgs = [x0, y0, r0, x1, y1, r1];
      return {
        addColorStop(offset, color) {
          stops.push([offset, color]);
        },
      };
    },
    fillRect(...args) {
      fillRectCalls++;
      rects.push(args);
    },
  };

  drawBacklight(ctx, [100, 100, 400, 300], 0);
  drawBacklight(ctx, [100, 100, 400, 300], -0.2);
  drawBacklight(ctx, [100, 100, 400, 300], NaN);
  assert.equal(gradientCalls, 0);
  assert.equal(fillRectCalls, 0);

  drawBacklight(ctx, [100, 100, 400, 300], 0.5);
  assert.equal(gradientCalls, 1);
  assert.equal(fillRectCalls, 1);
  assert.equal(ctx.saved, 1);
  assert.equal(ctx.restored, 1);
  assert.deepEqual(ctx.gradArgs, [300, 250, 0, 300, 250, 400 * 0.78]);
  assert.equal(stops[0][0], 0);
  assert.equal(stops[0][1], "rgba(215, 224, 240, 0.11)");
  assert.equal(stops[stops.length - 1][0], 1);
  assert.equal(stops[stops.length - 1][1], "rgba(215, 224, 240, 0)");
  assert.equal(rects.length, 1);
});
