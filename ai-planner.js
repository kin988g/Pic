import { normalizeCleanup } from "./cleanup.js";
import { normalizeDefringe } from "./defringe.js";
import { normalizeDeskew } from "./deskew.js";
import { normalizeEnhance } from "./enhance.js";
import { normalizeRelight, RELIGHT_PRESETS } from "./relight.js";
import { normalizeShadow } from "./shadow.js";
import { normalizeUpscale } from "./upscale.js";

const VALID_MODES = new Set(["ai", "kit", "keep"]);
const VALID_UPSCALE = new Set(["off", "auto", "on"]);
const VALID_RELIGHT_PRESETS = new Set([
  "off",
  "dark-rim",
  "studio-soft",
  "metallic",
  "sculpt",
]);
const VALID_SHADOW_MODES = new Set(["flat", "ground"]);

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const num = (v, fallback, min, max) =>
  typeof v === "number" && Number.isFinite(v) ? clamp(v, min, max) : fallback;

function normalizeCropFrac(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
  // Accept both [0, 0.35] fractions and [1, 35] percentages gracefully.
  const frac = v > 1 ? v / 100 : v;
  return Math.round(clamp(frac, 0, 0.35) * 1000) / 1000;
}

function normalizeUnitStrength(v, fallback = 0) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  const frac = v > 1 ? v / 100 : v;
  return Math.round(clamp(frac, 0, 1) * 100) / 100;
}

export function sanitizeAiPlan(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const summary =
    typeof src.summary === "string" ? src.summary.trim().slice(0, 120) : "";

  const rawMode = typeof src.mode === "string" ? src.mode.trim().toLowerCase() : "";
  const mode = VALID_MODES.has(rawMode) ? rawMode : null;

  const rawRegions = Array.isArray(src.cleanupRegions) ? src.cleanupRegions : [];
  const cleanupRegions = [];
  for (const item of rawRegions) {
    if (!item || typeof item !== "object") continue;
    const x = num(item.x, NaN, 0, 0.98);
    const y = num(item.y, NaN, 0, 0.98);
    const w = num(item.w, NaN, 0.01, 1);
    const h = num(item.h, NaN, 0.01, 1);
    if (![x, y, w, h].every(Number.isFinite)) continue;
    const cw = Math.round(Math.min(w, 1 - x) * 10000) / 10000;
    const ch = Math.round(Math.min(h, 1 - y) * 10000) / 10000;
    if (cw < 0.01 || ch < 0.01) continue;
    // Guard against runaway boxes covering almost the entire frame (>80% area)
    if (cw * ch > 0.8) continue;
    const rawFill = typeof item.fill === "string" ? item.fill.trim().toLowerCase() : "bg";
    const fill = rawFill === "inpaint" ? "inpaint" : "bg";
    cleanupRegions.push({
      x: Math.round(x * 10000) / 10000,
      y: Math.round(y * 10000) / 10000,
      w: cw,
      h: ch,
      enabled: true,
      source: "ai",
      fill,
      bgColor: "",
      label: typeof item.label === "string" ? item.label.trim().slice(0, 60) : "",
    });
    if (cleanupRegions.length >= 14) break;
  }

  const rawCrop = src.crop && typeof src.crop === "object" ? src.crop : {};
  let top = normalizeCropFrac(rawCrop.top);
  let bottom = normalizeCropFrac(rawCrop.bottom);
  if (top + bottom > 0.45) bottom = Math.max(0, Math.round((0.45 - top) * 1000) / 1000);
  let left = normalizeCropFrac(rawCrop.left);
  let right = normalizeCropFrac(rawCrop.right);
  if (left + right > 0.45) right = Math.max(0, Math.round((0.45 - left) * 1000) / 1000);
  const crop = { top, bottom, left, right };

  const rawDeskew = src.deskew;
  const deskewSnap =
    rawDeskew && typeof rawDeskew === "object" &&
    ["auto", "horizontal", "vertical"].includes(String(rawDeskew.snap || "").trim().toLowerCase())
      ? String(rawDeskew.snap).trim().toLowerCase()
      : "auto";
  const deskew =
    rawDeskew === true
      ? { enabled: true, snap: "auto" }
      : rawDeskew && typeof rawDeskew === "object"
        ? { enabled: rawDeskew.enabled === true, snap: deskewSnap }
        : { enabled: false, snap: "auto" };

  let defringe = null;
  if (typeof src.defringe === "number" && Number.isFinite(src.defringe)) {
    defringe = { strength: normalizeUnitStrength(src.defringe, 0), halo: 0 };
  } else if (src.defringe && typeof src.defringe === "object") {
    defringe = {
      strength: normalizeUnitStrength(src.defringe.strength, 0),
      halo: Math.min(0.6, normalizeUnitStrength(src.defringe.halo, 0)),
    };
  }

  let upscale = null;
  if (typeof src.upscale === "string") {
    const rawUp = src.upscale.trim().toLowerCase();
    if (VALID_UPSCALE.has(rawUp)) upscale = { mode: rawUp, denoise: null };
  } else if (src.upscale && typeof src.upscale === "object") {
    const rawUp = String(src.upscale.mode || "").trim().toLowerCase();
    if (VALID_UPSCALE.has(rawUp)) {
      const denoise =
        typeof src.upscale.denoise === "number" && Number.isFinite(src.upscale.denoise)
          ? Math.round(clamp(src.upscale.denoise, 0, 65))
          : null;
      upscale = { mode: rawUp, denoise };
    }
  }

  const rawRel = src.relight && typeof src.relight === "object" ? src.relight : null;
  let relight = null;
  if (rawRel) {
    const rawPreset = String(rawRel.preset ?? rawRel.mode ?? "off")
      .trim()
      .toLowerCase();
    const preset = VALID_RELIGHT_PRESETS.has(rawPreset) ? rawPreset : "off";
    const defaults = RELIGHT_PRESETS[preset] || RELIGHT_PRESETS.off;
    relight =
      preset === "off"
        ? { preset: "off", strength: 0, angle: -45, rim: 0, wrap: 0 }
        : {
            preset,
            strength: Math.round(num(rawRel.strength, defaults.strength, 0, 75)),
            angle: Math.round(num(rawRel.angle, defaults.angle, -180, 180)),
            rim: Math.round(num(rawRel.rim, defaults.rim, 0, 80)),
            wrap: Math.round(num(rawRel.wrap, defaults.wrap, 0, 60)),
          };
  }

  const rawSh = src.shadow && typeof src.shadow === "object" ? src.shadow : null;
  let shadow = null;
  if (rawSh) {
    const rawShMode = String(rawSh.mode || "flat").trim().toLowerCase();
    const shMode =
      rawShMode === "drop"
        ? "flat"
        : VALID_SHADOW_MODES.has(rawShMode)
          ? rawShMode
          : "flat";
    shadow = {
      enabled: rawSh.enabled === true,
      mode: shMode,
      opacity: Math.round(num(rawSh.opacity, 26, 0, 50)),
      softness:
        typeof rawSh.softness === "number" && Number.isFinite(rawSh.softness)
          ? Math.round(clamp(rawSh.softness, 20, 80))
          : null,
      offset:
        typeof rawSh.offset === "number" && Number.isFinite(rawSh.offset)
          ? Math.round(clamp(rawSh.offset, -45, 45))
          : null,
      elevation:
        typeof rawSh.elevation === "number" && Number.isFinite(rawSh.elevation)
          ? Math.round(clamp(rawSh.elevation, 8, 45))
          : null,
    };
  }

  const rawEnh = src.enhance && typeof src.enhance === "object" ? src.enhance : null;
  let enhance = null;
  if (rawEnh) {
    enhance = {
      auto: rawEnh.auto === true,
      exposure: Math.round(num(rawEnh.exposure, 0, -0.6, 0.8) * 20) / 20,
      temperature: Math.round(num(rawEnh.temperature, 0, -25, 25)),
      tint: Math.round(num(rawEnh.tint, 0, -15, 15)),
      contrast: Math.round(num(rawEnh.contrast, 0, -20, 30)),
      shadows: Math.round(num(rawEnh.shadows, 0, -15, 35)),
      clarity: Math.round(num(rawEnh.clarity, 0, 0, 40)),
      sharpen: Math.round(num(rawEnh.sharpen, 0, 0, 45)),
    };
  }

  return {
    summary: summary || "已根据画面内容生成单图最优处理方案",
    mode,
    cleanupRegions,
    crop,
    deskew,
    defringe,
    upscale,
    relight,
    shadow,
    enhance,
  };
}

export function describeAiPlanActions(plan) {
  if (!plan || typeof plan !== "object") return [];
  const tags = [];
  if (plan.mode === "kit") tags.push("多配件抠图");
  else if (plan.mode === "ai") tags.push("AI 抠图");
  else if (plan.mode === "keep") tags.push("保留原底");

  const bgCount = (plan.cleanupRegions || []).filter((r) => r.fill !== "inpaint").length;
  const inpaintCount = (plan.cleanupRegions || []).filter((r) => r.fill === "inpaint").length;
  if (bgCount > 0) tags.push(`背景消除 ${bgCount} 处`);
  if (inpaintCount > 0) tags.push(`AI 修复 ${inpaintCount} 处`);

  const c = plan.crop || {};
  if ((c.top || 0) + (c.bottom || 0) + (c.left || 0) + (c.right || 0) > 0) {
    tags.push("裁切边条");
  }
  if (plan.deskew === true || plan.deskew?.enabled) tags.push("自动扶正");
  const upMode = typeof plan.upscale === "string" ? plan.upscale : plan.upscale?.mode;
  if (upMode === "on") tags.push("2× 超分");
  const defStrength =
    typeof plan.defringe === "number" ? plan.defringe : plan.defringe?.strength;
  const defHalo =
    typeof plan.defringe === "object" && plan.defringe ? plan.defringe.halo : 0;
  if (typeof defStrength === "number" && defStrength >= 0.15) {
    tags.push(`去白边 ${Math.round(defStrength * 100)}%`);
  }
  if (defHalo >= 0.15) {
    tags.push("轮廓背光");
  }
  if (plan.relight && plan.relight.preset !== "off" && plan.relight.strength > 0) {
    const map = {
      "studio-soft": "棚拍柔光",
      "dark-rim": "深底轮廓光",
      metallic: "金属质感",
      sculpt: "立体塑形",
    };
    tags.push(map[plan.relight.preset] || "重打光");
  }
  if (plan.shadow?.enabled) {
    tags.push(plan.shadow.mode === "ground" ? "接地投影" : "平铺软影");
  }
  if (
    plan.enhance &&
    (plan.enhance.auto ||
      plan.enhance.contrast ||
      plan.enhance.clarity ||
      plan.enhance.sharpen ||
      plan.enhance.shadows ||
      plan.enhance.exposure ||
      plan.enhance.temperature ||
      plan.enhance.tint)
  ) {
    tags.push("细节增强");
  }
  return tags;
}

/**
 * Merge DeepSeek's per-image recommendations into base settings without
 * overwriting the user's brand template (canvas size, bg, logo, text/table layers)
 * or manually drawn cleanup regions.
 */
export function applyAiPlanToSettings(baseSettings, plan) {
  if (!plan || typeof plan !== "object") return baseSettings;
  const out = structuredClone(baseSettings);

  if (plan.mode) out.mode = plan.mode;

  const baseCleanup = normalizeCleanup(out.cleanup);
  const manualRegions = baseCleanup.regions.filter((r) => r.source !== "ai");
  const nextCrop = {
    top: Math.max(baseCleanup.crop.top, plan.crop?.top || 0),
    bottom: Math.max(baseCleanup.crop.bottom, plan.crop?.bottom || 0),
    left: Math.max(baseCleanup.crop.left, plan.crop?.left || 0),
    right: Math.max(baseCleanup.crop.right, plan.crop?.right || 0),
  };
  out.cleanup = normalizeCleanup({
    ...baseCleanup,
    crop: nextCrop,
    regions: [...manualRegions, ...(plan.cleanupRegions || [])],
  });

  const deskewEnabled = plan.deskew === true || plan.deskew?.enabled === true;
  if (deskewEnabled) {
    out.deskew = normalizeDeskew({
      ...out.deskew,
      enabled: true,
      snap: plan.deskew?.snap || out.deskew?.snap || "auto",
    });
  } else if (plan.mode === "kit") {
    out.deskew = normalizeDeskew({
      ...out.deskew,
      enabled: false,
    });
  }

  if (typeof plan.defringe === "number") {
    const baseDefringe = normalizeDefringe(out.defringe);
    out.defringe = normalizeDefringe({
      ...baseDefringe,
      strength: Math.max(baseDefringe.strength, plan.defringe),
    });
  } else if (plan.defringe && typeof plan.defringe === "object") {
    const baseDefringe = normalizeDefringe(out.defringe);
    out.defringe = normalizeDefringe({
      ...baseDefringe,
      strength: Math.max(baseDefringe.strength, plan.defringe.strength || 0),
      halo: Math.max(baseDefringe.halo, plan.defringe.halo || 0),
    });
  }

  if (plan.upscale) {
    const baseUpscale = normalizeUpscale(out.upscale);
    const upMode = typeof plan.upscale === "string" ? plan.upscale : plan.upscale.mode;
    const upDenoise =
      typeof plan.upscale === "object" && Number.isFinite(plan.upscale.denoise)
        ? plan.upscale.denoise
        : baseUpscale.denoise;
    out.upscale = normalizeUpscale({
      ...baseUpscale,
      mode: upMode,
      denoise: upDenoise,
    });
  }

  if (plan.relight) {
    if (plan.relight.preset !== "off" && plan.relight.strength > 0) {
      const presetDefaults =
        RELIGHT_PRESETS[plan.relight.preset] || RELIGHT_PRESETS.off;
      out.relight = normalizeRelight({
        preset: plan.relight.preset,
        strength: plan.relight.strength,
        angle:
          Number.isFinite(plan.relight.angle)
            ? plan.relight.angle
            : presetDefaults.angle,
        rim:
          Number.isFinite(plan.relight.rim)
            ? plan.relight.rim
            : presetDefaults.rim,
        wrap:
          Number.isFinite(plan.relight.wrap)
            ? plan.relight.wrap
            : presetDefaults.wrap,
      });
    }
  }

  if (plan.shadow) {
    const baseShadow = normalizeShadow(out.shadow);
    if (plan.mode === "keep") {
      out.shadow = normalizeShadow({ ...baseShadow, enabled: false });
    } else if (plan.shadow.enabled) {
      out.shadow = normalizeShadow({
        ...baseShadow,
        enabled: true,
        mode: plan.shadow.mode,
        opacity: plan.shadow.opacity,
        softness: Number.isFinite(plan.shadow.softness)
          ? plan.shadow.softness
          : baseShadow.softness,
        offset: Number.isFinite(plan.shadow.offset)
          ? plan.shadow.offset
          : baseShadow.offset,
        elevation: Number.isFinite(plan.shadow.elevation)
          ? plan.shadow.elevation
          : baseShadow.elevation,
      });
    }
  }

  if (plan.enhance) {
    const baseEnh = normalizeEnhance(out.enhance);
    out.enhance = normalizeEnhance({
      ...baseEnh,
      auto: baseEnh.auto || plan.enhance.auto,
      exposure: baseEnh.exposure || plan.enhance.exposure,
      temperature: baseEnh.temperature || plan.enhance.temperature || 0,
      tint: baseEnh.tint || plan.enhance.tint || 0,
      contrast: baseEnh.contrast || plan.enhance.contrast,
      shadows: baseEnh.shadows || plan.enhance.shadows,
      clarity: Math.max(baseEnh.clarity, plan.enhance.clarity || 0),
      sharpen: Math.max(baseEnh.sharpen, plan.enhance.sharpen || 0),
    });
  }

  return out;
}

const planCache = new WeakMap();
const inflightCache = new WeakMap();
let cachedStatus = null;

export async function checkPlannerStatus(force = false) {
  if (cachedStatus && !force) return cachedStatus;
  try {
    const res = await fetch("/__deepseek/status", { cache: "no-store" });
    if (!res.ok) {
      cachedStatus = { available: false, model: "deepseek-flash" };
      return cachedStatus;
    }
    const data = await res.json();
    cachedStatus = {
      available: data?.available === true,
      model: data?.model || "deepseek-flash",
    };
    return cachedStatus;
  } catch {
    cachedStatus = { available: false, model: "deepseek-flash" };
    return cachedStatus;
  }
}

export function getCachedAiPlan(file) {
  return file ? planCache.get(file) || null : null;
}

export function clearAiPlanCache(file) {
  if (file) {
    planCache.delete(file);
    inflightCache.delete(file);
  }
}

export function encodeImageForPlanner(source, maxSide = 1024) {
  const sw = source.naturalWidth || source.width || 1;
  const sh = source.naturalHeight || source.height || 1;
  const scale = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * scale));
  const h = Math.max(1, Math.round(sh * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, w, h);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.86);
  canvas.width = 0;
  return dataUrl;
}

export async function analyzeImageWithDeepSeek(
  file,
  source,
  meta = {},
  { force = false } = {},
) {
  if (!force && planCache.has(file)) {
    return planCache.get(file);
  }
  if (!force && inflightCache.has(file)) {
    return inflightCache.get(file);
  }

  const job = (async () => {
    const imageDataUrl = encodeImageForPlanner(source, 1024);
    const res = await fetch("/__deepseek/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        imageDataUrl,
        meta: {
          fileName: file?.name || "",
          width: source.naturalWidth || source.width || 0,
          height: source.naturalHeight || source.height || 0,
          ...meta,
        },
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `DeepSeek 分析失败 (${res.status})`);
    }
    const plan = {
      ...sanitizeAiPlan(data.plan),
      model: data.model || "deepseek-flash",
      latencyMs: data.latencyMs || 0,
      usage: data.usage || null,
    };
    planCache.set(file, plan);
    return plan;
  })();

  inflightCache.set(file, job);
  try {
    return await job;
  } finally {
    if (inflightCache.get(file) === job) {
      inflightCache.delete(file);
    }
  }
}
