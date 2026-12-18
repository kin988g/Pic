import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeShadow,
  analyzeFootprint,
  drawGroundShadow,
  drawShadow,
} from "./shadow.js";

function makeRgba(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  if (fill) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const a = fill(x, y);
        if (a > 0) {
          const i = (y * width + x) * 4;
          data[i + 3] = a;
        }
      }
    }
  }
  return data;
}

function createMockContext(width = 1024, height = 1024, pixelProvider = null) {
  const ops = [];
  let saveDepth = 0;
  const ctx = {
    canvas: { width, height },
    filter: "none",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    fillStyle: "#000",
    imageSmoothingQuality: "low",
    ops,
    get saveDepth() {
      return saveDepth;
    },
    save() {
      saveDepth++;
      ops.push({ type: "save" });
    },
    restore() {
      saveDepth--;
      ops.push({ type: "restore" });
    },
    translate(tx, ty) {
      ops.push({ type: "translate", tx, ty });
    },
    scale(sx, sy) {
      ops.push({ type: "scale", sx, sy });
    },
    transform(a, b, c, d, e, f) {
      ops.push({ type: "transform", a, b, c, d, e, f });
    },
    beginPath() {
      ops.push({ type: "beginPath" });
    },
    arc(x, y, r, s, e) {
      ops.push({ type: "arc", x, y, r, s, e });
    },
    fill() {
      ops.push({
        type: "fill",
        filter: this.filter,
        globalAlpha: this.globalAlpha,
        fillStyle: this.fillStyle,
      });
    },
    fillRect(x, y, w, h) {
      ops.push({
        type: "fillRect",
        x,
        y,
        w,
        h,
        globalCompositeOperation: this.globalCompositeOperation,
        fillStyle: this.fillStyle,
      });
    },
    drawImage(...args) {
      ops.push({
        type: "drawImage",
        args,
        filter: this.filter,
        globalAlpha: this.globalAlpha,
        globalCompositeOperation: this.globalCompositeOperation,
      });
    },
    createLinearGradient(x0, y0, x1, y1) {
      const stops = [];
      const grad = {
        kind: "linear",
        x0,
        y0,
        x1,
        y1,
        stops,
        addColorStop(offset, color) {
          stops.push([offset, color]);
        },
      };
      ops.push({ type: "createLinearGradient", grad });
      return grad;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      const stops = [];
      const grad = {
        kind: "radial",
        x0,
        y0,
        r0,
        x1,
        y1,
        r1,
        stops,
        addColorStop(offset, color) {
          stops.push([offset, color]);
        },
      };
      ops.push({ type: "createRadialGradient", grad });
      return grad;
    },
    getImageData(sx, sy, sw, sh) {
      if (pixelProvider) return { data: pixelProvider(sw, sh) };
      return { data: new Uint8ClampedArray(sw * sh * 4) };
    },
  };
  return ctx;
}

function createMockCanvas(pixelProvider = null) {
  const ctx = createMockContext(0, 0, pixelProvider);
  const canvas = {
    get width() {
      return ctx.canvas.width;
    },
    set width(v) {
      ctx.canvas.width = v;
    },
    get height() {
      return ctx.canvas.height;
    },
    set height(v) {
      ctx.canvas.height = v;
    },
    ctx,
    getContext() {
      return ctx;
    },
  };
  return canvas;
}

test("shadow defaults preserve older projects and skip all drawing", () => {
  assert.deepEqual(normalizeShadow(), {
    enabled: false,
    mode: "flat",
    opacity: 30,
    softness: 50,
    offset: 12,
    elevation: 18,
  });
  // Legacy settings without mode/elevation seamlessly upgrade with flat mode
  assert.deepEqual(
    normalizeShadow({ enabled: true, opacity: 40, softness: 60, offset: -15 }),
    {
      enabled: true,
      mode: "flat",
      opacity: 40,
      softness: 60,
      offset: -15,
      elevation: 18,
    },
  );
  assert.equal(drawShadow(null, null, null, null), undefined);
  assert.equal(
    drawShadow(null, null, null, null, { enabled: true, opacity: 0 }),
    undefined,
  );
});

test("shadow settings reject invalid mode/nonnumeric values and clamp elevation", () => {
  assert.deepEqual(
    normalizeShadow({
      enabled: "false",
      mode: "perspective-3d",
      opacity: 999,
      softness: NaN,
      offset: -900,
      elevation: 250,
    }),
    {
      enabled: false,
      mode: "flat",
      opacity: 80,
      softness: 50,
      offset: -100,
      elevation: 100,
    },
  );
  assert.deepEqual(
    normalizeShadow({
      enabled: true,
      mode: "ground",
      opacity: 32,
      softness: 45,
      offset: 14,
      elevation: -25,
    }),
    {
      enabled: true,
      mode: "ground",
      opacity: 32,
      softness: 45,
      offset: 14,
      elevation: 0,
    },
  );
  assert.equal(normalizeShadow({ mode: null, elevation: "bad" }).mode, "flat");
  assert.equal(normalizeShadow({ mode: null, elevation: "bad" }).elevation, 18);
  assert.equal(normalizeShadow({ elevation: 24.6 }).elevation, 25);
});

test("analyzeFootprint handles empty canvas and invalid dimensions", () => {
  const blank = analyzeFootprint(makeRgba(32, 32), 32, 32);
  assert.equal(blank.empty, true);
  assert.equal(blank.maxY, -1);
  assert.equal(blank.footWidth, 0);
  assert.equal(blank.contactCount, 0);
  assert.deepEqual(blank.contactSpans, []);

  const invalid = analyzeFootprint(null, 0, 0);
  assert.equal(invalid.empty, true);
  assert.equal(invalid.bottomY.length, 0);
});

test("analyzeFootprint detects multi-foot silhouette and separates elevated center", () => {
  // 100x100 canvas: subject spans y=10..99 (height=90, 12% tolerance = 10px => y >= 89 is grounded)
  // Upper body: x=20..79, y=10..60
  // Left foot: x=20..34, y=61..99 (bottomY=99)
  // Right foot: x=65..79, y=61..95 (bottomY=95, within 10px of 99)
  // Middle gap: x=35..64 ends at y=60 (39px above maxY, NOT grounded)
  const rgba = makeRgba(100, 100, (x, y) => {
    if (x >= 20 && x <= 79 && y >= 10 && y <= 60) return 255;
    if (x >= 20 && x <= 34 && y > 60 && y <= 99) return 255;
    if (x >= 65 && x <= 79 && y > 60 && y <= 95) return 255;
    return 0;
  });
  const fp = analyzeFootprint(rgba, 100, 100);
  assert.equal(fp.empty, false);
  assert.equal(fp.minX, 20);
  assert.equal(fp.maxX, 79);
  assert.equal(fp.minY, 10);
  assert.equal(fp.maxY, 99);
  assert.equal(fp.subjectHeight, 90);
  assert.equal(fp.bottomY[25], 99);
  assert.equal(fp.bottomY[50], 60);
  assert.equal(fp.bottomY[70], 95);
  assert.equal(fp.bottomY[5], -1);
  assert.equal(fp.footLeft, 20);
  assert.equal(fp.footRight, 79);
  assert.equal(fp.footWidth, 60);
  assert.equal(fp.contactColumns[25], 1);
  assert.equal(fp.contactColumns[50], 0);
  assert.equal(fp.contactColumns[70], 1);
  assert.equal(fp.contactSpans.length, 2);
  assert.equal(fp.contactSpans[0].left, 20);
  assert.equal(fp.contactSpans[0].right, 34);
  assert.equal(fp.contactSpans[1].left, 65);
  assert.equal(fp.contactSpans[1].right, 79);
});

test("analyzeFootprint isolates grounded end on tilted bottom silhouette", () => {
  // 100x100 canvas: tilted bar from (10, 10..49) sloping down to (89, 50..99)
  // For x in 10..89, bottomY ramps linearly from 50 to 99; subjectHeight = 90 => tol = 10px (bottomY >= 89)
  const rgba = makeRgba(100, 100, (x, y) => {
    if (x < 10 || x > 89) return 0;
    const t = (x - 10) / 79;
    const top = Math.round(10 + t * 40);
    const bot = Math.round(50 + t * 49);
    return y >= top && y <= bot ? 255 : 0;
  });
  const fp = analyzeFootprint(rgba, 100, 100);
  assert.equal(fp.empty, false);
  assert.equal(fp.maxY, 99);
  // Only the right-hand grounded edge (bottomY >= 89) should be inside the contact footprint
  assert.ok(
    fp.footLeft > 65 && fp.footLeft < 80,
    `unexpected footLeft=${fp.footLeft}`,
  );
  assert.equal(fp.footRight, 89);
  assert.equal(fp.contactColumns[15], 0);
  assert.equal(fp.contactColumns[89], 1);
  assert.equal(fp.contactSpans.length, 1);
});

test("drawGroundShadow renders 3 studio layers with transform, skew, falloff and Contact AO", () => {
  const maskRgba = makeRgba(100, 100, (x, y) =>
    x >= 20 && x <= 79 && y >= 10 && y <= 99 ? 255 : 0,
  );
  const fp = analyzeFootprint(maskRgba, 100, 100);
  const maskCanvas = createMockCanvas();
  maskCanvas.width = 100;
  maskCanvas.height = 100;

  const created = [];
  const makeCanvas = () => {
    const c = createMockCanvas();
    created.push(c);
    return c;
  };

  const ctx = createMockContext(1024, 1024);
  drawGroundShadow(
    ctx,
    maskCanvas,
    [212, 212, 600, 600],
    fp,
    {
      enabled: true,
      mode: "ground",
      opacity: 40,
      softness: 50,
      offset: 25,
      elevation: 20,
    },
    makeCanvas,
  );

  // Balanced save/restore and cleaned-up offscreen canvases
  assert.equal(ctx.saveDepth, 0);
  assert.equal(created.length, 2);
  assert.equal(created[0].width, 0);
  assert.equal(created[1].width, 0);

  // Layer 3: Ambient Ground Glow uses radial gradient + arc + fill + blur
  const radial = ctx.ops.find((o) => o.type === "createRadialGradient");
  const fillOp = ctx.ops.find((o) => o.type === "fill");
  assert.ok(radial, "expected radial gradient for ambient ground glow");
  assert.ok(fillOp, "expected fill call for ambient ground glow");
  assert.match(fillOp.filter, /^blur\(/);

  // Layer 2: Core Ground Shadow uses perspective Y-compression (0.16..0.30) + skewX + blur
  const transformOp = ctx.ops.find((o) => o.type === "transform");
  assert.ok(transformOp, "expected affine transform for core ground shadow");
  assert.ok(
    transformOp.d >= 0.16 && transformOp.d <= 0.3,
    `compressY ${transformOp.d} out of [0.16, 0.30]`,
  );
  assert.ok(
    transformOp.c < 0,
    "positive offset must produce negative -skewX matrix term",
  );

  // Offscreen core canvas applies vertical destination-in falloff gradient
  const coreMaskFill = created[0].ctx.ops.find(
    (o) =>
      o.type === "fillRect" && o.globalCompositeOperation === "destination-in",
  );
  assert.ok(
    coreMaskFill,
    "expected vertical distance falloff mask on core shadow canvas",
  );

  // Layer 1: Contact AO draws bottom 14% silhouette squashed to 0.06..0.10 * subjH with tight blur
  const drawCalls = ctx.ops.filter((o) => o.type === "drawImage");
  assert.equal(
    drawCalls.length,
    2,
    "expected 2 drawImage layers (Core Shadow + Contact AO)",
  );
  const aoCall = drawCalls[1];
  const [, , , , aoHeight] = aoCall.args;
  const subjH = (fp.subjectHeight / 100) * 600;
  assert.ok(
    aoHeight >= subjH * 0.059 && aoHeight <= subjH * 0.101,
    `Contact AO height ${aoHeight} outside 0.06..0.10 * ${subjH}`,
  );
  const aoBlurMatch = /^blur\(([0-9.]+)px\)$/.exec(aoCall.filter);
  assert.ok(
    aoBlurMatch,
    `expected blur filter on Contact AO, got ${aoCall.filter}`,
  );
  const aoBlurPx = Number(aoBlurMatch[1]);
  assert.ok(
    aoBlurPx >= 1.2 && aoBlurPx <= 3.1,
    `Contact AO blur ${aoBlurPx}px out of range`,
  );

  // Higher elevation increases perspective stretch (compressY) and flipped offset flips skewX
  const ctxHigh = createMockContext(1024, 1024);
  drawGroundShadow(
    ctxHigh,
    maskCanvas,
    [212, 212, 600, 600],
    fp,
    {
      enabled: true,
      mode: "ground",
      opacity: 40,
      softness: 50,
      offset: -25,
      elevation: 90,
    },
    () => createMockCanvas(),
  );
  const highTransform = ctxHigh.ops.find((o) => o.type === "transform");
  assert.ok(
    highTransform.d > transformOp.d,
    "higher elevation should stretch compressY",
  );
  assert.ok(highTransform.c > 0, "negative offset should flip skewX direction");
});

test("drawShadow in ground mode validates transparent border and skips opaque frames with warning", () => {
  const prevDoc = globalThis.document;
  try {
    // 1. Opaque source (no transparent border) -> returns warning and draws nothing on target ctx
    globalThis.document = {
      createElement() {
        return createMockCanvas((w, h) => makeRgba(w, h, () => 255));
      },
    };
    const destOpaque = createMockContext(1024, 1024);
    const opaqueWarn = drawShadow(destOpaque, {}, null, [200, 200, 600, 600], {
      enabled: true,
      mode: "ground",
      opacity: 40,
      softness: 45,
      offset: 14,
      elevation: 18,
    });
    assert.equal(opaqueWarn, "透明边缘不足，已跳过阴影，请检查抠图");
    assert.equal(destOpaque.ops.length, 0);

    // 2. Empty transparent source -> returns warning and draws nothing
    globalThis.document = {
      createElement() {
        return createMockCanvas((w, h) => makeRgba(w, h, () => 0));
      },
    };
    const destEmpty = createMockContext(1024, 1024);
    const emptyWarn = drawShadow(destEmpty, {}, null, [200, 200, 600, 600], {
      enabled: true,
      mode: "ground",
      opacity: 40,
      softness: 45,
      offset: 14,
      elevation: 18,
    });
    assert.equal(emptyWarn, "未检测到可见主体，已跳过阴影");
    assert.equal(destEmpty.ops.length, 0);

    // 3. Valid cutout (centered subject with clean transparent border) -> draws 3-layer ground shadow
    globalThis.document = {
      createElement() {
        return createMockCanvas((w, h) =>
          makeRgba(w, h, (x, y) =>
            x >= Math.floor(w * 0.2) &&
            x <= Math.floor(w * 0.8) &&
            y >= Math.floor(h * 0.15) &&
            y <= Math.floor(h * 0.9)
              ? 255
              : 0,
          ),
        );
      },
    };
    const destGround = createMockContext(1024, 1024);
    const okGround = drawShadow(destGround, {}, null, [200, 200, 600, 600], {
      enabled: true,
      mode: "ground",
      opacity: 32,
      softness: 45,
      offset: 14,
      elevation: 18,
    });
    assert.equal(okGround, undefined);
    assert.equal(destGround.saveDepth, 0);
    assert.ok(destGround.ops.some((o) => o.type === "createRadialGradient"));
    assert.ok(destGround.ops.some((o) => o.type === "transform"));
    assert.equal(
      destGround.ops.filter((o) => o.type === "drawImage").length,
      2,
    );

    // 4. Flat mode remains unchanged (2 drawImage calls, no ground perspective transform)
    const destFlat = createMockContext(1024, 1024);
    const okFlat = drawShadow(destFlat, {}, null, [200, 200, 600, 600], {
      enabled: true,
      mode: "flat",
      opacity: 30,
      softness: 50,
      offset: 12,
    });
    assert.equal(okFlat, undefined);
    assert.equal(destFlat.saveDepth, 0);
    assert.equal(
      destFlat.ops.some((o) => o.type === "transform"),
      false,
    );
    assert.equal(destFlat.ops.filter((o) => o.type === "drawImage").length, 2);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("drawGroundShadow attenuates Contact AO per column by true ground contact gap on tilted bases", () => {
  // 100x100 tilted bar: right end touches y=99, left end floats at y=87 (gap=12 > tol=10)
  const maskRgba = makeRgba(100, 100, (x, y) => {
    if (x < 10 || x > 89) return 0;
    const t = (x - 10) / 79;
    const bot = Math.round(87 + t * 12);
    return y >= 10 && y <= bot ? 255 : 0;
  });
  const fp = analyzeFootprint(maskRgba, 100, 100);
  const maskCanvas = createMockCanvas();
  maskCanvas.width = 100;
  maskCanvas.height = 100;

  let writtenContactData = null;
  let createdIdx = 0;
  const makeCanvas = () => {
    const idx = createdIdx++;
    const c = createMockCanvas();
    if (idx === 1) {
      // Instrument contactCanvas getImageData/putImageData with opaque black band
      c.ctx.getImageData = (_x, _y, w, h) => ({
        data: makeRgba(w, h, () => 255),
      });
      c.ctx.putImageData = (img) => {
        writtenContactData = new Uint8ClampedArray(img.data);
      };
    }
    return c;
  };

  const ctx = createMockContext(1024, 1024);
  drawGroundShadow(
    ctx,
    maskCanvas,
    [212, 212, 600, 600],
    fp,
    { enabled: true, mode: "ground", opacity: 40, softness: 45, offset: 14, elevation: 20 },
    makeCanvas,
  );

  assert.ok(writtenContactData, "expected per-column Contact AO attenuation pass");
  // Column x=89 (gap=0, touching ground) stays opaque 255; x=10 (gap=12, elevated) strongly attenuated (<30); x=2 (empty) -> 0
  const groundedA = writtenContactData[89 * 4 + 3];
  const elevatedA = writtenContactData[10 * 4 + 3];
  const emptyA = writtenContactData[2 * 4 + 3];
  assert.equal(groundedA, 255);
  assert.ok(elevatedA < 30, `expected elevated column attenuated (<30), got ${elevatedA}`);
  assert.equal(emptyA, 0);
});
