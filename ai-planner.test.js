import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeAiPlan,
  applyAiPlanToSettings,
  describeAiPlanActions,
} from "./ai-planner.js";
import { defaultCleanup } from "./cleanup.js";

test("sanitizeAiPlan clamps coordinates, normalizes percent/unit scales, and drops invalid or giant boxes", () => {
  const plan = sanitizeAiPlan({
    summary: "检测到散装金属弹簧与底部促销红条，建议多配件抠图并清除文字",
    mode: "kit",
    cleanupRegions: [
      { x: 0.05, y: 0.1, w: 0.35, h: 0.12, fill: "bg", label: "左上角卖点" },
      { x: 0.4, y: 0.4, w: 0.2, h: 0.15, fill: "inpaint", label: "中央图标" },
      { x: 0, y: 0, w: 0.95, h: 0.95, fill: "bg", label: "误框全图应丢弃" },
      { x: 0.9, y: 0.9, w: 0.5, h: 0.5, fill: "bg", label: "边界钳位" },
    ],
    crop: { top: 0, bottom: 16, left: 0, right: 0 },
    deskew: { enabled: false, snap: "horizontal" },
    defringe: { strength: 45, halo: 30 },
    upscale: { mode: "on", denoise: 35 },
    relight: { mode: "studio-soft", strength: 30 },
    shadow: { enabled: true, mode: "drop", opacity: 24, softness: 55, offset: 14, elevation: 20 },
    enhance: { auto: true, temperature: -12, tint: 4, contrast: 12, clarity: 18, sharpen: 22 },
  });

  assert.equal(plan.mode, "kit");
  assert.equal(plan.cleanupRegions.length, 3);
  assert.equal(plan.cleanupRegions[0].source, "ai");
  assert.equal(plan.cleanupRegions[0].fill, "bg");
  assert.equal(plan.cleanupRegions[1].fill, "inpaint");
  assert.equal(plan.cleanupRegions[2].w, 0.1);
  assert.equal(plan.cleanupRegions[2].h, 0.1);
  assert.equal(plan.crop.bottom, 0.16);
  assert.deepEqual(plan.defringe, { strength: 0.45, halo: 0.3 });
  assert.deepEqual(plan.upscale, { mode: "on", denoise: 35 });
  // Inherits preset angle/rim/wrap when DeepSeek omits them instead of zeroing!
  assert.deepEqual(plan.relight, {
    preset: "studio-soft",
    strength: 30,
    angle: -48,
    rim: 16,
    wrap: 16,
  });
  assert.deepEqual(plan.shadow, {
    enabled: true,
    mode: "flat",
    opacity: 24,
    softness: 55,
    offset: 14,
    elevation: 20,
  });
  assert.equal(plan.enhance.auto, true);
  assert.equal(plan.enhance.temperature, -12);
  assert.equal(plan.enhance.tint, 4);
  assert.equal(plan.enhance.clarity, 18);

  const actions = describeAiPlanActions(plan);
  assert.ok(actions.includes("多配件抠图"));
  assert.ok(actions.includes("背景消除 2 处"));
  assert.ok(actions.includes("AI 修复 1 处"));
  assert.ok(actions.includes("2× 超分"));
  assert.ok(actions.includes("去白边 45%"));
  assert.ok(actions.includes("轮廓背光"));
  assert.ok(actions.includes("棚拍柔光"));
  assert.ok(actions.includes("平铺软影"));
});

test("applyAiPlanToSettings preserves brand template and manual cleanup boxes while applying full relight/defringe/upscale/enhance/shadow", () => {
  const base = {
    size: "1024",
    bg: "#f5f5f5",
    bgStyle: "radial-light",
    mode: "ai",
    logoData: "data:image/png;base64,abc",
    layers: [{ id: "t1", type: "text", text: "CIKR" }],
    cleanup: {
      ...defaultCleanup(),
      regions: [
        { x: 0.01, y: 0.01, w: 0.1, h: 0.05, enabled: true, source: "box", fill: "bg", bgColor: "", label: "手动框" },
        { x: 0.5, y: 0.5, w: 0.1, h: 0.05, enabled: true, source: "ai", fill: "bg", bgColor: "", label: "旧AI框" },
      ],
    },
    deskew: { enabled: false, maxAngle: 20, snap: "auto" },
    defringe: { strength: 0.2, halo: 0.1 },
    upscale: { mode: "off", denoise: 25, scale: 2 },
    relight: { preset: "off", strength: 0, angle: -45, rim: 0, wrap: 0 },
    shadow: { enabled: false, mode: "ground", opacity: 30, softness: 50, offset: 12, elevation: 18 },
    enhance: { auto: false, exposure: 0, temperature: 0, tint: 0, contrast: 0, shadows: 0, clarity: 0, sharpen: 0 },
  };

  const plan = sanitizeAiPlan({
    mode: "kit",
    cleanupRegions: [
      { x: 0.1, y: 0.85, w: 0.8, h: 0.12, fill: "bg", label: "底部促销条" },
    ],
    defringe: { strength: 0.5, halo: 0.35 },
    upscale: { mode: "auto", denoise: 30 },
    relight: { preset: "metallic", strength: 36 },
    shadow: { enabled: true, mode: "flat", opacity: 25, softness: 60, offset: 16, elevation: 22 },
    enhance: { auto: true, temperature: -10, clarity: 15, sharpen: 20 },
  });

  const merged = applyAiPlanToSettings(base, plan);

  // Brand template untouched
  assert.equal(merged.size, "1024");
  assert.equal(merged.bg, "#f5f5f5");
  assert.equal(merged.bgStyle, "radial-light");
  assert.equal(merged.logoData, "data:image/png;base64,abc");
  assert.equal(merged.layers.length, 1);

  // Manual box preserved, old AI box replaced by new AI box
  assert.equal(merged.cleanup.regions.length, 2);
  assert.equal(merged.cleanup.regions[0].label, "手动框");
  assert.equal(merged.cleanup.regions[1].label, "底部促销条");
  assert.equal(merged.cleanup.regions[1].source, "ai");

  // AI settings applied INCLUDING metallic preset rim/wrap/angle (never zeroed by base off!)
  assert.equal(merged.mode, "kit");
  assert.equal(merged.defringe.strength, 0.5);
  assert.equal(merged.defringe.halo, 0.35);
  assert.equal(merged.upscale.mode, "auto");
  assert.equal(merged.upscale.denoise, 30);
  assert.equal(merged.relight.preset, "metallic");
  assert.equal(merged.relight.strength, 36);
  assert.equal(merged.relight.angle, -40);
  assert.equal(merged.relight.rim, 56);
  assert.equal(merged.relight.wrap, 20);
  assert.equal(merged.shadow.enabled, true);
  assert.equal(merged.shadow.mode, "flat");
  assert.equal(merged.shadow.softness, 60);
  assert.equal(merged.shadow.offset, 16);
  assert.equal(merged.shadow.elevation, 22);
  assert.equal(merged.enhance.auto, true);
  assert.equal(merged.enhance.temperature, -10);
  assert.equal(merged.enhance.clarity, 15);
  assert.equal(merged.enhance.sharpen, 20);
});
