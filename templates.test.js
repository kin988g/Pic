import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBgStyle,
  drawBackground,
  builtinTemplates,
} from "./templates.js";
import { normalizeLayers } from "./layers.js";

test("normalizeBgStyle sanitizes unknown styles to solid", () => {
  assert.equal(normalizeBgStyle(), "solid");
  assert.equal(normalizeBgStyle("bogus"), "solid");
  assert.equal(normalizeBgStyle("radial-light"), "radial-light");
  assert.equal(normalizeBgStyle("radial-dark"), "radial-dark");
});

test("drawBackground supports solid and radial gradients", () => {
  const stops = [];
  const rects = [];
  const ctx = {
    createRadialGradient() {
      return {
        addColorStop(offset, color) {
          stops.push([offset, color]);
        },
      };
    },
    fillRect(...args) {
      rects.push(args);
    },
  };
  drawBackground(ctx, 1024, "#ffffff", "solid");
  assert.equal(ctx.fillStyle, "#ffffff");
  assert.equal(stops.length, 0);

  drawBackground(ctx, 1024, "#eff1f5", "radial-light");
  assert.deepEqual(stops, [
    [0, "#f3f5f9"],
    [1, "#dfe3e9"],
  ]);

  stops.length = 0;
  drawBackground(ctx, 1024, "#1e2025", "radial-dark");
  assert.deepEqual(stops, [
    [0, "#2b2f36"],
    [1, "#181a1f"],
  ]);
  assert.equal(rects.length, 3);
});

test("builtin CIKR templates lock 1024 canvas, logo position and valid layers", () => {
  assert.equal(builtinTemplates.length, 3);
  const base = {
    size: "1200",
    scale: "90",
    mode: "keep",
    diff: "40",
    title: "old",
    pos: "底部",
    ink: "#192334",
    font: "5",
    width: "15",
    corner: "左上",
    pattern: "{SKU}_{序号}",
    format: "webp",
    bg: "#ffffff",
    bgStyle: "solid",
    logoData: "",
    offset: { subject: [0, 0], text: [0, 0], logo: [0, 0] },
    shadow: { on: false, strength: 0.25, blur: 0.4, offsetX: 0 },
    layers: [],
  };
  const fakeLogo = "data:image/png;base64,iVBORw0KGgo=";
  const offsets = new Set();
  for (const tpl of builtinTemplates) {
    const built = tpl.build(base, fakeLogo);
    assert.equal(built.size, "1024");
    assert.equal(built.corner, "右上");
    assert.equal(built.width, "13");
    assert.equal(built.logoData, fakeLogo);
    offsets.add(JSON.stringify(built.offset.logo));
    const layers = normalizeLayers(built.layers);
    assert.equal(layers.length, built.layers.length);
    assert.ok(layers.some((l) => l.type === "shape" && l.color === "#ff7414"));
    assert.ok(layers.some((l) => l.type === "text" && l.align === "left" && l.weight === "900"));
    if (tpl.id === "cikr-visual-dark") {
      assert.deepEqual(built.defringe, { strength: 0.45, halo: 0.4 });
    } else {
      assert.deepEqual(built.defringe, { strength: 0, halo: 0 });
    }
  }
  assert.equal(offsets.size, 1, "all CIKR templates must lock the exact same logo offset");
});
