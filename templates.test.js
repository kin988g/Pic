import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBgStyle,
  drawBackground,
  builtinTemplates,
} from "./templates.js";
import { normalizeLayers, parseTableRows } from "./layers.js";
import { normalizeShadow } from "./shadow.js";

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
      assert.deepEqual(built.defringe, { strength: 0.68, halo: 0.38 });
      assert.equal(built.relight.preset, "dark-rim");
      assert.equal(built.relight.strength, 38);
      assert.equal(built.relight.rim, 52);
      assert.deepEqual(built.shadow, {
        enabled: true,
        mode: "ground",
        opacity: 52,
        softness: 55,
        offset: 10,
        elevation: 16,
      });
    } else {
      assert.deepEqual(built.defringe, { strength: 0.25, halo: 0 });
      assert.equal(built.relight.preset, "studio-soft");
      assert.equal(built.relight.strength, 24);
      assert.deepEqual(built.shadow, {
        enabled: true,
        mode: "ground",
        opacity: 32,
        softness: 45,
        offset: 14,
        elevation: 18,
      });
    }
    assert.equal(built.shadow.mode, "ground");
    assert.deepEqual(normalizeShadow(built.shadow), built.shadow);
  }
  assert.equal(offsets.size, 1, "all CIKR templates must lock the exact same logo offset");

  const infoLight = builtinTemplates
    .find((t) => t.id === "cikr-info-light")
    .build(base, fakeLogo);
  assert.equal(infoLight.autoFit, true);
  assert.deepEqual(infoLight.offset.subject, [0, 0]);
  const visualDark = builtinTemplates
    .find((t) => t.id === "cikr-visual-dark")
    .build({ ...base, autoFit: true }, fakeLogo);
  assert.equal(visualDark.autoFit, false);
  const visualLight = builtinTemplates
    .find((t) => t.id === "cikr-visual-light")
    .build({ ...base, autoFit: true }, fakeLogo);
  assert.equal(visualLight.autoFit, false);
  const infoLayers = normalizeLayers(infoLight.layers);
  assert.equal(infoLayers.length, 3);
  assert.equal(infoLayers[0].type, "shape");
  assert.equal(infoLayers[0].color, "#ff7414");
  assert.equal(infoLayers[1].type, "text");
  assert.equal(infoLayers[1].text, "Materials");
  assert.equal(infoLayers[1].align, "left");
  assert.equal(infoLayers[1].weight, "900");
  assert.equal(infoLayers[2].type, "table");
  assert.equal(infoLayers[2].hideEmpty, true);
  assert.equal(infoLayers[2].width, 0.875);
  assert.equal(infoLayers[2].split, 0.33);
  const parsed = parseTableRows(infoLayers[2].rows, (s) => s, true);
  assert.equal(parsed.length, 4);
  assert.deepEqual(
    parsed.map((r) => r.key),
    ["Piston Rack", "Piston Sleeve", "Piston Head", "O-Ring"],
  );
});
