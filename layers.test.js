import test from "node:test";
import assert from "node:assert/strict";
import { normalizeLayers, drawLayers, parseTableRows } from "./layers.js";
test("layer settings sanitize fractions and reject remote images", () => {
  assert.deepEqual(normalizeLayers(), []);
  const [l] = normalizeLayers([
    null,
    { type: "bogus" },
    { type: "image", src: "https://bad/", width: 2, x: -1 },
  ]);
  assert.equal(l.src, "");
  assert.equal(l.width, 1);
  assert.equal(l.x, 0);
});
test("layer order, field substitution, visibility, hit boxes", async () => {
  const ops = [],
    boxes = {};
  const ctx = {
    save() {},
    restore() {},
    fillRect() {
      ops.push("rect");
    },
    fillText(str) {
      ops.push(str);
    },
    measureText() {
      return { width: 20 };
    },
  };
  await drawLayers(
    ctx,
    100,
    [
      { type: "shape" },
      { type: "text", visible: false },
      { type: "text", text: "{SKU}" },
    ],
    (str) => str.replace("{SKU}", "A012"),
    boxes,
  );
  assert.deepEqual(ops, ["rect", "A012"]);
  assert.deepEqual(boxes.extra2, [40, 47, 20, 6]);
  assert.equal(boxes.extra1, undefined);
});
import { drawTitle } from "./layers.js";
import { snap } from "./layout.js";
test("wrap fields and center the multiline title with cover", () => {
  const lines = [];
  const ctx = {
    measureText: (t) => ({ width: t.length * 20 }),
    fillText: (t) => lines.push(t),
    fillRect() {},
  };
  drawTitle(
    ctx,
    100,
    { font: 5, pos: "顶部", cover: true },
    "AB CD EFGH",
    (_, ...rect) => rect,
  );
  assert.deepEqual(lines, ["AB", "CD", "EFGH"]);
});
test("snap near edges, center or bypass", () => {
  assert.equal(snap(0.505, 0.2, 400, false), 0.5);
  assert.equal(snap(0.903, 0.2, 400, false), 0.9);
  assert.equal(snap(0.505, 0.2, 400, true), 0.505);
});
test("rotated shape bounding box", async () => {
  const boxes = {};
  const ctx = {
    save() {},
    restore() {},
    fillRect() {},
    translate() {},
    rotate() {},
  };
  await drawLayers(
    ctx,
    100,
    [{ type: "shape", rotation: 90, width: 0.3, height: 0.1 }],
    (s) => s,
    boxes,
  );
  assert.deepEqual(boxes.extra0.map(Math.round), [45, 35, 10, 30]);
});
test("left-aligned text weight and thin divider shapes", async () => {
  const boxes = {};
  const calls = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(...args) {
      calls.push(["rect", ...args]);
    },
    fillText(str, x) {
      calls.push(["text", str, x, ctx.textAlign, ctx.font]);
    },
    measureText() {
      return { width: 30 };
    },
  };
  await drawLayers(
    ctx,
    100,
    [
      {
        type: "text",
        text: "Title",
        align: "left",
        weight: "900",
        x: 0.5,
        y: 0.2,
        width: 0.8,
        font: 0.08,
      },
      {
        type: "shape",
        x: 0.5,
        y: 0.3,
        width: 0.875,
        height: 0.002,
      },
    ],
    (s) => s,
    boxes,
  );
  assert.equal(calls[0][0], "text");
  assert.equal(Math.round(calls[0][2]), 10);
  assert.equal(calls[0][3], "left");
  assert.match(calls[0][4], /^900 /);
  assert.equal(Math.round(boxes.extra0[0]), 10);
  assert.equal(Math.round(boxes.extra0[2]), 30);
  assert.equal(calls[1][0], "rect");
  assert.ok(calls[1][4] < 1);
});
test("normalizeLayers sanitizes table defaults, ranges, colors and array rows", () => {
  const [def, custom, empty] = normalizeLayers([
    { type: "table" },
    {
      type: "table",
      rowHeight: 0.5,
      split: 0.05,
      color: "bad",
      valueColor: "#112233",
      lineColor: "nope",
      borderColor: "#445566",
      hideEmpty: false,
      rows: [
        ["Material", "{材质}"],
        { key: "Weight", value: "{重量}" },
        "Size: {尺寸}",
      ],
    },
    { type: "table", rows: "" },
  ]);
  assert.equal(def.width, 0.875);
  assert.equal(def.font, 0.029);
  assert.equal(def.rowHeight, 0.062);
  assert.equal(def.split, 0.33);
  assert.equal(def.color, "#1c1f23");
  assert.equal(def.valueColor, "#30343a");
  assert.equal(def.lineColor, "#bcc2cc");
  assert.equal(def.borderColor, "#666c76");
  assert.equal(def.hideEmpty, true);
  assert.equal(def.rows.split("\n").length, 4);

  assert.equal(custom.rowHeight, 0.15);
  assert.equal(custom.split, 0.15);
  assert.equal(custom.color, "#1c1f23");
  assert.equal(custom.valueColor, "#112233");
  assert.equal(custom.lineColor, "#bcc2cc");
  assert.equal(custom.borderColor, "#445566");
  assert.equal(custom.hideEmpty, false);
  assert.equal(
    custom.rows,
    "Material | {材质}\nWeight | {重量}\nSize: {尺寸}",
  );
  assert.equal(empty.rows, "");
});
test("parseTableRows supports pipe/colon, placeholder expansion and hideEmpty", () => {
  const data = { 材质: "PA66", 重量: "  ", 尺寸: "", 数量: 0, 标签: "Ratio" };
  const expand = (s) =>
    s.replace(/\{([^{}]+)\}/g, (_, k) => (Object.hasOwn(data, k) ? data[k] : ""));
  const rows = [
    "Material | {材质}",
    "Weight: {重量}",
    "Size | {尺寸}",
    "Count: {数量}",
    "{标签} | 18:1",
    "   ",
  ].join("\n");

  assert.deepEqual(parseTableRows(rows, expand, true), [
    { key: "Material", value: "PA66" },
    { key: "Count", value: "0" },
    { key: "Ratio", value: "18:1" },
  ]);
  assert.deepEqual(parseTableRows(rows, expand, false), [
    { key: "Material", value: "PA66" },
    { key: "Weight", value: "" },
    { key: "Size", value: "" },
    { key: "Count", value: "0" },
    { key: "Ratio", value: "18:1" },
  ]);
  assert.deepEqual(
    parseTableRows([["A", "1"], ["B", ""]], (s) => s, true),
    [{ key: "A", value: "1" }],
  );
  assert.deepEqual(parseTableRows(null, expand, true), []);
});
test("drawLayers renders table rows, compacts height on empty rows and records hit box", async () => {
  const data = { 材质: "Toughened PA66", 重量: "", 尺寸: "68mm", 包装: " " };
  const expand = (s) =>
    s.replace(/\{([^{}]+)\}/g, (_, k) => (Object.hasOwn(data, k) ? data[k] : ""));
  const rects = [];
  const texts = [];
  const ctx = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    save() {},
    restore() {},
    fillRect(x, y, w, h) {
      rects.push({ x, y, w, h, color: ctx.fillStyle });
    },
    fillText(str, x, y) {
      texts.push({
        str,
        x,
        y,
        color: ctx.fillStyle,
        align: ctx.textAlign,
        font: ctx.font,
      });
    },
    measureText(str) {
      return { width: str.length * 8 };
    },
  };
  const baseTable = {
    type: "table",
    x: 0.5,
    y: 0.3,
    width: 0.875,
    rowHeight: 0.0625,
    split: 0.33,
    font: 0.029,
    rows: [
      "Material | {材质}",
      "Weight | {重量}",
      "Size | {尺寸}",
      "Package | {包装}",
    ].join("\n"),
    hideEmpty: true,
  };

  const boxes = {};
  await drawLayers(ctx, 1024, [baseTable], expand, boxes);

  // Only 2 of 4 rows are visible -> total height compacts from 256 to 128 centered at y = 307.2
  assert.equal(Math.round(boxes.extra0[0]), 64);
  assert.equal(Math.round(boxes.extra0[2]), 896);
  assert.equal(Math.round(boxes.extra0[3]), 128);
  assert.equal(Math.round(boxes.extra0[1] + boxes.extra0[3] / 2), Math.round(0.3 * 1024));

  // Top border (2px), 1 inner divider (1.5px), bottom border (2px)
  assert.equal(rects.length, 3);
  assert.equal(rects[0].h, 2);
  assert.equal(rects[0].color, "#666c76");
  assert.equal(rects[1].h, 1.5);
  assert.equal(rects[1].color, "#bcc2cc");
  assert.equal(rects[2].h, 2);
  assert.equal(rects[2].color, "#666c76");

  // Left keys use 700 bold + #1c1f23, right values use 600 + #30343a, both left-aligned
  assert.deepEqual(
    texts.map((t) => t.str),
    ["Material", "Toughened PA66", "Size", "68mm"],
  );
  assert.equal(texts[0].align, "left");
  assert.match(texts[0].font, /^700 /);
  assert.equal(texts[0].color, "#1c1f23");
  assert.equal(texts[1].align, "left");
  assert.match(texts[1].font, /^600 /);
  assert.equal(texts[1].color, "#30343a");
  assert.ok(texts[1].x > texts[0].x);

  // Compare with hideEmpty: false -> full 4 rows height (256px)
  const fullBoxes = {};
  await drawLayers(ctx, 1024, [{ ...baseTable, hideEmpty: false }], expand, fullBoxes);
  assert.equal(Math.round(fullBoxes.extra0[3]), 256);

  // When all rows are hidden/empty, skip drawing and leave no hit box
  rects.length = 0;
  texts.length = 0;
  const emptyBoxes = {};
  await drawLayers(
    ctx,
    1024,
    [{ ...baseTable, rows: "Weight | {重量}\nPackage | {包装}" }],
    expand,
    emptyBoxes,
  );
  assert.equal(rects.length, 0);
  assert.equal(texts.length, 0);
  assert.equal(emptyBoxes.extra0, undefined);
});
