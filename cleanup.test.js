import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultCleanup,
  normalizeCleanup,
  activeCleanup,
  cleanupSignature,
  splitCleanupRegions,
  needsCleanupAlpha,
  applyCleanupFill,
  applyCleanupAlpha,
  parseWhitelist,
  filterOcrRegions,
  mergeAutoRegions,
} from "./cleanup.js";

test("normalizeCleanup clamps crops, prevents over-crop, and sanitizes regions", () => {
  const empty = normalizeCleanup();
  assert.equal(activeCleanup(empty), false);
  assert.equal(cleanupSignature(empty), "");
  assert.equal(empty.autoText, false);
  assert.equal(empty.whitelist, "");
  assert.equal(empty.inpaintMode, "fast");
  assert.deepEqual(empty, defaultCleanup());

  const clamped = normalizeCleanup({
    crop: { top: 0.7, bottom: 0.5, left: -1, right: 0.9 },
    regions: [
      null,
      { x: 0.8, y: 0.1, w: 0.5, h: 0.2, source: "ocr", label: "  OLD LOGO  " },
      { x: 0.1, y: 0.2, w: 0.3, h: 0.1, enabled: false },
    ],
  });
  assert.equal(clamped.crop.top, 0.7);
  assert.equal(clamped.crop.bottom, 0.2);
  assert.equal(clamped.crop.left, 0);
  assert.equal(clamped.crop.right, 0.8);
  assert.equal(clamped.regions.length, 2);
  assert.equal(clamped.regions[0].w, 0.2);
  assert.equal(clamped.regions[0].source, "ocr");
  assert.equal(clamped.regions[0].label, "OLD LOGO");
  assert.equal(clamped.regions[1].enabled, false);
  assert.equal(clamped.autoText, false);
  assert.equal(clamped.whitelist, "");
  assert.equal(activeCleanup(clamped), true);
});

test("normalizeCleanup sanitizes autoText and whitelist while remaining backward-compatible", () => {
  const legacy = normalizeCleanup({
    crop: { top: 0, bottom: 0, left: 0, right: 0 },
    regions: [],
  });
  assert.equal(legacy.autoText, false);
  assert.equal(legacy.whitelist, "");
  assert.equal(activeCleanup(legacy), false);

  const invalid = normalizeCleanup({
    autoText: "true",
    whitelist: 12345,
  });
  assert.equal(invalid.autoText, false);
  assert.equal(invalid.whitelist, "");

  const longText = "  CIKR, PA66  " + "x".repeat(600);
  const valid = normalizeCleanup({
    autoText: true,
    whitelist: longText,
  });
  assert.equal(valid.autoText, true);
  assert.equal(valid.whitelist.length, 500);
  assert.equal(valid.whitelist.startsWith("CIKR, PA66"), true);
  assert.equal(activeCleanup(valid), true);
});

test("parseWhitelist splits English/Chinese punctuation and newlines, normalizes case, and deduplicates", () => {
  assert.deepEqual(parseWhitelist(""), []);
  assert.deepEqual(parseWhitelist(null), []);
  assert.deepEqual(parseWhitelist(undefined), []);
  assert.deepEqual(
    parseWhitelist(" CIKR, PA66，ABS; nylon；POM\n7075\r\n cikr , pa66 "),
    ["cikr", "pa66", "abs", "nylon", "pom", "7075"],
  );
});

test("filterOcrRegions protects whitelisted lines case-insensitively and converts remaining rows", () => {
  const rows = [
    { x: 0.1, y: 0.1, w: 0.2, h: 0.05, label: "CIKR Official" },
    { x: 0.1, y: 0.2, w: 0.2, h: 0.05, label: "材质：pa66 尼龙" },
    { x: 0.1, y: 0.3, w: 0.2, h: 0.05, label: "限时特价 99元" },
    { x: 0.1, y: 0.4, w: 0.2, h: 0.05, label: "  OLD WATERMARK  " },
    { x: 0.1, y: 0.5, w: 0, h: 0.05, label: "Invalid Zero Width" },
    null,
  ];
  const filtered = filterOcrRegions(rows, "cikr，PA66；ABS\n促销");
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered[0], {
    x: 0.1,
    y: 0.3,
    w: 0.2,
    h: 0.05,
    enabled: true,
    source: "ocr",
    label: "限时特价 99元",
  });
  assert.equal(filtered[1].label, "OLD WATERMARK");
  assert.equal(filtered[1].source, "ocr");
  assert.equal(filtered[1].enabled, true);

  // Empty whitelist keeps all valid rows
  const all = filterOcrRegions(rows, "");
  assert.equal(all.length, 4);

  // Also accepts pre-parsed array whitelist
  const fromArray = filterOcrRegions(rows, ["CIKR", "尼龙"]);
  assert.equal(fromArray.length, 2);
});

test("mergeAutoRegions preserves manual boxes and replaces old OCR regions with per-image auto detections", () => {
  const base = {
    crop: { top: 0.1, bottom: 0, left: 0, right: 0 },
    autoText: true,
    whitelist: "CIKR, PA66",
    regions: [
      { x: 0.78, y: 0.02, w: 0.2, h: 0.14, enabled: true, source: "box", label: "右上角标" },
      { x: 0.05, y: 0.05, w: 0.3, h: 0.08, enabled: true, source: "ocr", label: "旧图文字" },
    ],
  };
  const detected = [
    { x: 0.2, y: 0.85, w: 0.4, h: 0.06, label: "当前图水印" },
  ];

  const merged = mergeAutoRegions(base, detected);
  assert.equal(merged.crop.top, 0.1);
  assert.equal(merged.autoText, true);
  assert.equal(merged.whitelist, "CIKR, PA66");
  assert.equal(merged.regions.length, 2);
  assert.equal(merged.regions[0].source, "box");
  assert.equal(merged.regions[0].label, "右上角标");
  assert.equal(merged.regions[1].source, "ocr");
  assert.equal(merged.regions[1].label, "当前图水印");
  assert.equal(merged.regions[1].enabled, true);

  // Empty auto detections on a clean image clear stale OCR boxes while keeping manual boxes
  const cleanImageMerged = mergeAutoRegions(base, []);
  assert.equal(cleanImageMerged.regions.length, 1);
  assert.equal(cleanImageMerged.regions[0].source, "box");
  assert.equal(base.regions.length, 2);
});

test("cleanupSignature ignores disabled regions and distinguishes autoText, whitelist, and merged auto regions", () => {
  const a = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, enabled: false }],
  });
  const b = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [],
  });
  const c = cleanupSignature({
    crop: { top: 0.4, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, enabled: true }],
  });
  assert.equal(a, b);
  assert.notEqual(a, c);

  const autoNoWl = cleanupSignature({ autoText: true, whitelist: "" });
  const autoWl1 = cleanupSignature({ autoText: true, whitelist: "CIKR, PA66" });
  const autoWl1Same = cleanupSignature({ autoText: true, whitelist: " cikr，pa66 " });
  const autoWl2 = cleanupSignature({ autoText: true, whitelist: "CIKR" });
  assert.notEqual(autoNoWl, "");
  assert.notEqual(autoNoWl, autoWl1);
  assert.equal(autoWl1, autoWl1Same);
  assert.notEqual(autoWl1, autoWl2);

  const baseAuto = { autoText: true, whitelist: "CIKR" };
  const sigImgA = cleanupSignature(
    mergeAutoRegions(baseAuto, [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05, label: "A" }]),
  );
  const sigImgB = cleanupSignature(
    mergeAutoRegions(baseAuto, [{ x: 0.5, y: 0.8, w: 0.2, h: 0.05, label: "B" }]),
  );
  assert.notEqual(sigImgA, sigImgB);
  assert.notEqual(sigImgA, autoWl2);
});

test("applyCleanupFill and applyCleanupAlpha clear cropped and masked rectangles", () => {
  const filled = [];
  const cleared = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(...args) {
      filled.push(args);
    },
    clearRect(...args) {
      cleared.push(args);
    },
  };
  const cfg = {
    crop: { top: 0.2, bottom: 0, left: 0, right: 0 },
    regions: [
      { x: 0.8, y: 0.05, w: 0.15, h: 0.1, enabled: true, source: "box" },
      { x: 0.1, y: 0.5, w: 0.2, h: 0.1, enabled: false, source: "ocr" },
    ],
  };
  assert.equal(applyCleanupFill(ctx, 1000, 1000, cfg), true);
  assert.equal(applyCleanupAlpha(ctx, 1000, 1000, cfg), true);
  assert.equal(filled.length, 2);
  assert.equal(cleared.length, 2);
  assert.deepEqual(cleared[0], [0, 0, 1000, 200]);
  assert.deepEqual(cleared[1], [798, 48, 154, 104]);
});

test("normalizeCleanup sanitizes inpaintMode, preserves legacy fast default, and smart mode preserves reconstructed regions in applyCleanupAlpha", () => {
  // Legacy payload without inpaintMode defaults to "fast"
  const legacy = normalizeCleanup({
    crop: { top: 0.1, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.2, y: 0.2, w: 0.3, h: 0.1, enabled: true }],
  });
  assert.equal(legacy.inpaintMode, "fast");

  // Unknown inpaintMode falls back safely to "fast"
  assert.equal(normalizeCleanup({ inpaintMode: "turbo" }).inpaintMode, "fast");
  assert.equal(normalizeCleanup({ inpaintMode: 123 }).inpaintMode, "fast");

  // Valid "smart" mode is preserved and reflected in signature
  const smart = normalizeCleanup({
    crop: { top: 0.1, bottom: 0, left: 0, right: 0 },
    regions: [{ x: 0.2, y: 0.2, w: 0.3, h: 0.1, enabled: true }],
    inpaintMode: "smart",
  });
  assert.equal(smart.inpaintMode, "smart");
  assert.notEqual(cleanupSignature(smart), cleanupSignature(legacy));
  assert.equal(cleanupSignature(smart).endsWith("|smart"), true);

  // Only inpaintMode:"smart" without active crops/regions/autoText is still inactive
  assert.equal(activeCleanup(normalizeCleanup({ inpaintMode: "smart" })), false);
  assert.equal(cleanupSignature(normalizeCleanup({ inpaintMode: "smart" })), "");

  // In smart mode, applyCleanupAlpha clears cropped margins only (leaving inpainted subject regions intact)
  const cleared = [];
  const ctx = {
    clearRect(...args) {
      cleared.push(args);
    },
  };
  assert.equal(applyCleanupAlpha(ctx, 1000, 1000, smart), true);
  assert.deepEqual(cleared, [[0, 0, 1000, 100]]);
});

test("region fill modes ('bg', 'color', 'inpaint') partition cleanly, clear to background in smart mode, and support canvas-bg in keep mode", () => {
  const cfg = normalizeCleanup({
    inpaintMode: "smart",
    regions: [
      { x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "bg", label: "背景消除区" },
      { x: 0.4, y: 0.1, w: 0.2, h: 0.1, fill: "bg", bgColor: "canvas", label: "画布背景区" },
      { x: 0.1, y: 0.4, w: 0.2, h: 0.1, fill: "color", bgColor: "#EFF1F5", label: "纯色覆盖" },
      { x: 0.5, y: 0.5, w: 0.2, h: 0.1, fill: "inpaint", label: "AI修复区" },
      { x: 0.7, y: 0.7, w: 0.1, h: 0.1, fill: "bogus", bgColor: "not-a-color" },
    ],
  });

  // Sanitization checks
  assert.equal(cfg.regions[0].fill, "bg");
  assert.equal(cfg.regions[0].bgColor, "");
  assert.equal(cfg.regions[1].fill, "bg");
  assert.equal(cfg.regions[1].bgColor, "canvas");
  assert.equal(cfg.regions[2].fill, "color");
  assert.equal(cfg.regions[2].bgColor, "#eff1f5");
  assert.equal(cfg.regions[3].fill, "inpaint");
  assert.equal(cfg.regions[4].fill, "auto");
  assert.equal(cfg.regions[4].bgColor, "");

  // Partitioning: 'bg' and 'color' bypass AI inpaint; 'inpaint' + legacy 'auto' under smart go to AI inpaint
  const { bgRegions, inpaintRegions } = splitCleanupRegions(cfg);
  assert.equal(bgRegions.length, 3);
  assert.equal(inpaintRegions.length, 2);
  assert.deepEqual(
    bgRegions.map((r) => r.fill),
    ["bg", "bg", "color"],
  );
  assert.deepEqual(
    inpaintRegions.map((r) => r.fill),
    ["inpaint", "auto"],
  );

  // Signature changes when fill or bgColor changes
  const sigA = cleanupSignature({
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "bg" }],
  });
  const sigB = cleanupSignature({
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "bg", bgColor: "canvas" }],
  });
  const sigC = cleanupSignature({
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "color", bgColor: "#ffffff" }],
  });
  assert.notEqual(sigA, sigB);
  assert.notEqual(sigA, sigC);
  assert.notEqual(sigB, sigC);

  // Cutout mode alpha clearing: clears BOTH 'bg' regions even when inpaintMode === 'smart',
  // while preserving 'color', 'inpaint', and 'auto' (smart) regions.
  assert.equal(needsCleanupAlpha(cfg, "ai"), true);
  const clearedAi = [];
  assert.equal(
    applyCleanupAlpha(
      { clearRect: (...args) => clearedAi.push(args) },
      1000,
      1000,
      cfg,
    ),
    true,
  );
  assert.equal(clearedAi.length, 2);
  assert.deepEqual(clearedAi[0], [98, 98, 204, 104]);
  assert.deepEqual(clearedAi[1], [398, 98, 204, 104]);

  // Keep mode alpha clearing: clears ONLY bg+canvas region so canvas background shows through
  assert.equal(needsCleanupAlpha(cfg, "keep"), true);
  const clearedKeep = [];
  assert.equal(
    applyCleanupAlpha(
      { clearRect: (...args) => clearedKeep.push(args) },
      1000,
      1000,
      cfg,
      { keepMode: true },
    ),
    true,
  );
  assert.deepEqual(clearedKeep, [[398, 98, 204, 104]]);

  // Keep mode with only surrounding-bg region does not punch transparent holes
  const keepSurrounding = normalizeCleanup({
    regions: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "bg" }],
  });
  assert.equal(needsCleanupAlpha(keepSurrounding, "keep"), false);
  assert.equal(needsCleanupAlpha(keepSurrounding, "ai"), true);

  // applyCleanupFill honors explicit hex color and canvasBg
  const fillCalls = [];
  const fillCtx = {
    fillStyle: "",
    save() {},
    restore() {},
    fillRect(x, y, rw, rh) {
      fillCalls.push({ style: this.fillStyle, rect: [x, y, rw, rh] });
    },
  };
  applyCleanupFill(
    fillCtx,
    1000,
    1000,
    {
      regions: [
        { x: 0.1, y: 0.1, w: 0.2, h: 0.1, fill: "color", bgColor: "#123456" },
        { x: 0.4, y: 0.1, w: 0.2, h: 0.1, fill: "bg", bgColor: "canvas" },
      ],
    },
    { canvasBg: "#eff1f5" },
  );
  assert.equal(fillCalls.length, 2);
  assert.equal(fillCalls[0].style, "#123456");
  assert.equal(fillCalls[1].style, "#eff1f5");
});
