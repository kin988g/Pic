import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultCleanup,
  normalizeCleanup,
  activeCleanup,
  cleanupSignature,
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
