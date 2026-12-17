import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COLLAGE,
  normalizeCollage,
  resolveLabels,
  computeCollageLayout,
  drawCollageLabels,
} from "./collage.js";

test("normalizeCollage applies safe defaults and clamps/sanitizes all fields", () => {
  assert.deepEqual(normalizeCollage(), DEFAULT_COLLAGE);
  assert.deepEqual(normalizeCollage(null), DEFAULT_COLLAGE);
  assert.deepEqual(normalizeCollage("bad"), DEFAULT_COLLAGE);

  const clamped = normalizeCollage({
    on: true,
    maxItems: 12,
    gap: 0.5,
    showLabels: false,
    labels: "M90, M100",
    showNote: false,
    noteText: "Custom comparison note",
    ink: "#1a2b3c",
  });
  assert.deepEqual(clamped, {
    on: true,
    maxItems: 6,
    gap: 0.12,
    showLabels: false,
    labels: "M90, M100",
    showNote: false,
    noteText: "Custom comparison note",
    ink: "#1a2b3c",
  });

  const lowAndInvalid = normalizeCollage({
    on: "yes",
    maxItems: 1,
    gap: -0.2,
    ink: "#fff",
    noteText: 123,
  });
  assert.equal(lowAndInvalid.on, false);
  assert.equal(lowAndInvalid.maxItems, 2);
  assert.equal(lowAndInvalid.gap, 0);
  assert.equal(lowAndInvalid.ink, "#3d4249");
  assert.equal(lowAndInvalid.noteText, "Options shown for comparison");
  assert.equal(lowAndInvalid.showLabels, true);
  assert.equal(lowAndInvalid.showNote, true);

  const nonFinite = normalizeCollage({ maxItems: NaN, gap: Infinity });
  assert.equal(nonFinite.maxItems, 6);
  assert.equal(nonFinite.gap, 0.03);
});

test("resolveLabels strips SKU prefix and extensions, supports custom overrides", () => {
  const files = [
    { name: "CK-100_Red.jpg" },
    { name: "ck_100-Blue_Matte.png" },
    { name: "folder/CK-100_14T.webp" },
    { name: "CK-100.jpg" },
  ];
  assert.deepEqual(resolveLabels(files, "CK-100", ""), [
    "Red",
    "Blue Matte",
    "14T",
    "#4",
  ]);

  // Does not strip SKU when followed by another alphanumeric character (e.g. A01 vs A010)
  assert.deepEqual(
    resolveLabels([{ name: "A010_Black.jpg" }, { name: "A01_Silver.jpg" }], "A01", ""),
    ["A010 Black", "Silver"],
  );

  // Comma, Chinese comma, and newline custom labels override per slot; empty slot falls back
  assert.deepEqual(
    resolveLabels(files, "CK-100", "M90, , M110\r\nM120"),
    ["M90", "Blue Matte", "M110", "M120"],
  );
  assert.deepEqual(
    resolveLabels(["a.png", "b.png", "c.png"], "", "红，蓝，绿"),
    ["红", "蓝", "绿"],
  );
});

test("computeCollageLayout arranges 2 to 6 items within safe margins with equal height and zero stretching", () => {
  const s = 1024;
  const safeLeft = s * 0.0625;
  const safeRight = s * (1 - 0.0625);
  const catalog = [
    { width: 200, height: 600 }, // tall
    { width: 400, height: 400 }, // square
    { width: 500, height: 300 }, // wide
    { width: 260, height: 520 }, // slim
    { width: 350, height: 450 }, // portrait
    { width: 420, height: 360 }, // landscape
  ];

  for (let count = 2; count <= 6; count++) {
    const items = catalog.slice(0, count);
    const box = { x: 0, y: 220, width: s, height: 560, canvasSize: s };
    const rects = computeCollageLayout(items, box, 0.03);
    assert.equal(rects.length, count);

    const expectedH = rects[0][3];
    const expectedY = rects[0][1];
    for (let i = 0; i < count; i++) {
      const [x, y, w, h] = rects[i];
      assert.ok(w > 0 && h > 0, "positive dimensions");
      assert.ok(x >= safeLeft - 1e-6, `item ${i} respects left safe margin`);
      assert.ok(x + w <= safeRight + 1e-6, `item ${i} respects right safe margin`);
      assert.ok(y >= box.y - 1e-6 && y + h <= box.y + box.height + 1e-6, "inside vertical box");
      assert.ok(Math.abs(h - expectedH) < 1e-6, "equal height across items");
      assert.ok(Math.abs(y - expectedY) < 1e-6, "unified vertical alignment");
      const origRatio = items[i].width / items[i].height;
      assert.ok(Math.abs(w / h - origRatio) < 1e-6, "aspect ratio preserved without stretching");
      if (i > 0) {
        const prevRight = rects[i - 1][0] + rects[i - 1][2];
        assert.ok(x >= prevRight - 1e-6, "no horizontal overlap");
      }
    }

    // Group is horizontally centered in canvas
    const leftEdge = rects[0][0];
    const rightEdge = rects[count - 1][0] + rects[count - 1][2];
    assert.ok(Math.abs(leftEdge + rightEdge - s) < 1e-5, "group centered horizontally");
  }

  // Shifted box respects safe margins and bottom alignment
  const shifted = computeCollageLayout(
    [
      { width: 300, height: 400 },
      { width: 300, height: 400 },
    ],
    { x: 500, y: 200, width: 700, height: 500, canvasSize: s, align: "bottom" },
    0.03,
  );
  assert.ok(shifted[0][0] >= safeLeft - 1e-6);
  assert.ok(shifted[1][0] + shifted[1][2] <= safeRight + 1e-6);
  assert.ok(Math.abs(shifted[0][1] + shifted[0][3] - 700) < 1e-6);

  assert.deepEqual(computeCollageLayout([], [0, 0, s, s], 0.03), []);
});

test("drawCollageLabels draws aligned labels, bottom note, and adapts contrast on dark/light backgrounds", () => {
  function mockCtx() {
    const calls = [];
    const ctx = {
      font: "",
      fillStyle: "",
      textAlign: "",
      textBaseline: "",
      globalAlpha: 1,
      save() {},
      restore() {},
      measureText(str) {
        const m = /(\d+(?:\.\d+)?)px/.exec(this.font);
        const size = m ? Number(m[1]) : 20;
        return { width: str.length * size * 0.6 };
      },
      fillText(text, x, y, maxWidth) {
        calls.push({
          text,
          x,
          y,
          maxWidth,
          fillStyle: this.fillStyle,
          font: this.font,
          textAlign: this.textAlign,
          globalAlpha: this.globalAlpha,
        });
      },
    };
    return { ctx, calls };
  }

  const placements = [
    [100, 300, 180, 400],
    [320, 300, 180, 400],
    [540, 300, 180, 400],
  ];
  const labels = ["M90", "M100", "M110"];

  // Light background keeps default dark ink and aligns all labels on one Y baseline
  const light = mockCtx();
  drawCollageLabels(light.ctx, 1024, placements, labels, {
    showLabels: true,
    showNote: true,
    noteText: "Options shown for comparison",
    ink: "#3d4249",
    bgStyle: "radial-light",
  });
  assert.equal(light.calls.length, 4);
  const labelCalls = light.calls.slice(0, 3);
  const noteCall = light.calls[3];
  assert.deepEqual(
    labelCalls.map((c) => c.text),
    ["M90", "M100", "M110"],
  );
  assert.equal(labelCalls[0].y, labelCalls[1].y);
  assert.equal(labelCalls[1].y, labelCalls[2].y);
  assert.ok(labelCalls[0].y > 700 && labelCalls[0].y < noteCall.y);
  assert.deepEqual(
    labelCalls.map((c) => c.x),
    [190, 410, 630],
  );
  assert.equal(labelCalls[0].fillStyle, "#3d4249");
  assert.equal(noteCall.text, "Options shown for comparison");
  assert.equal(noteCall.x, 512);

  // Dark background auto-switches low-contrast dark ink to light ink
  const dark = mockCtx();
  drawCollageLabels(dark.ctx, 1024, placements, labels, {
    showLabels: true,
    showNote: true,
    ink: "#3d4249",
    bgStyle: "radial-dark",
  });
  assert.equal(dark.calls.length, 4);
  assert.equal(dark.calls[0].fillStyle, "#e6eaf2");
  assert.equal(dark.calls[3].fillStyle, "#e6eaf2");

  // Respects showLabels: false and showNote: false
  const noteOnly = mockCtx();
  drawCollageLabels(noteOnly.ctx, 1024, placements, labels, {
    showLabels: false,
    showNote: true,
    noteText: "Shown for comparison",
    ink: "#222222",
  });
  assert.equal(noteOnly.calls.length, 1);
  assert.equal(noteOnly.calls[0].text, "Shown for comparison");
  assert.equal(noteOnly.calls[0].fillStyle, "#222222");

  const none = mockCtx();
  drawCollageLabels(none.ctx, 1024, placements, labels, {
    showLabels: false,
    showNote: false,
  });
  assert.equal(none.calls.length, 0);
});
