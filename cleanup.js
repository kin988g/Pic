import { repairGradient } from "./repair.js";
import { drawBackground } from "./templates.js";
import {
  loadInpaintModel,
  getInpaintModelInfo,
  removeInpaintModel,
} from "./inpaint.js";
import {
  loadTextDetModel,
  getTextDetModelInfo,
  removeTextDetModel,
} from "./ocr.js";

const clamp = (n, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const num = (v, fallback, min, max) =>
  Number.isFinite(v) ? clamp(v, min, max) : fallback;
const REGION_FILLS = new Set(["auto", "bg", "color", "inpaint"]);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

function normalizeFill(value) {
  return REGION_FILLS.has(value) ? value : "auto";
}

function normalizeBgColor(value, fill) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (fill === "bg" && trimmed === "canvas") return "canvas";
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
  return "";
}

export const defaultCleanup = () => ({
  crop: { top: 0, bottom: 0, left: 0, right: 0 },
  regions: [],
  autoText: false,
  whitelist: "",
  inpaintMode: "fast",
});

export function parseWhitelist(str) {
  if (typeof str !== "string") return [];
  const seen = new Set();
  const out = [];
  for (const raw of str.split(/[,，;；\r\n]+/)) {
    const term = raw.trim().toLowerCase();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

export function filterOcrRegions(ocrRows, whitelist = "") {
  if (!Array.isArray(ocrRows)) return [];
  const terms = Array.isArray(whitelist)
    ? [
        ...new Set(
          whitelist
            .filter((t) => typeof t === "string")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ]
    : parseWhitelist(whitelist);
  const out = [];
  for (const row of ocrRows) {
    if (!row || typeof row !== "object") continue;
    const label = typeof row.label === "string" ? row.label.trim() : "";
    const lower = label.toLowerCase();
    if (terms.length && lower && terms.some((t) => lower.includes(t))) {
      continue;
    }
    if (
      !Number.isFinite(row.x) ||
      !Number.isFinite(row.y) ||
      !Number.isFinite(row.w) ||
      !Number.isFinite(row.h) ||
      row.w <= 0 ||
      row.h <= 0
    ) {
      continue;
    }
    out.push({
      x: row.x,
      y: row.y,
      w: row.w,
      h: row.h,
      enabled: true,
      source: "ocr",
      label: label.slice(0, 80),
    });
  }
  return out;
}

export function normalizeCleanup(value) {
  if (!value || typeof value !== "object") return defaultCleanup();
  const c = value.crop && typeof value.crop === "object" ? value.crop : {};
  let top = num(c.top, 0, 0, 0.8);
  let bottom = num(c.bottom, 0, 0, 0.8);
  if (top + bottom > 0.9) bottom = Math.max(0, Number((0.9 - top).toFixed(4)));
  let left = num(c.left, 0, 0, 0.8);
  let right = num(c.right, 0, 0, 0.8);
  if (left + right > 0.9) right = Math.max(0, Number((0.9 - left).toFixed(4)));
  const regions = Array.isArray(value.regions)
    ? value.regions
        .filter((r) => r && typeof r === "object")
        .slice(0, 120)
        .map((r) => {
          const x = num(r.x, 0, 0, 0.99);
          const y = num(r.y, 0, 0, 0.99);
          const w = num(r.w, 0.1, 0.005, Number((1 - x).toFixed(6)));
          const h = num(r.h, 0.05, 0.005, Number((1 - y).toFixed(6)));
          const fill = normalizeFill(r.fill);
          const bgColor = normalizeBgColor(r.bgColor, fill);
          return {
            x,
            y,
            w,
            h,
            enabled: r.enabled !== false,
            source:
              r.source === "ocr" || r.source === "ai" ? r.source : "box",
            fill,
            bgColor,
            label:
              typeof r.label === "string"
                ? r.label.trim().slice(0, 80)
                : "",
          };
        })
    : [];
  const autoText = value.autoText === true;
  const whitelist =
    typeof value.whitelist === "string"
      ? value.whitelist.trim().slice(0, 500)
      : "";
  const inpaintMode = value.inpaintMode === "smart" ? "smart" : "fast";
  return {
    crop: { top, bottom, left, right },
    regions,
    autoText,
    whitelist,
    inpaintMode,
  };
}

export function splitCleanupRegions(value) {
  const c = normalizeCleanup(value);
  const bgRegions = [];
  const inpaintRegions = [];
  for (const r of c.regions) {
    if (!r.enabled) continue;
    if (r.fill === "inpaint" || (r.fill === "auto" && c.inpaintMode === "smart")) {
      inpaintRegions.push(r);
    } else {
      bgRegions.push(r);
    }
  }
  return { bgRegions, inpaintRegions };
}

export function mergeAutoRegions(cleanup, autoRegions) {
  const base = normalizeCleanup(cleanup);
  if (!Array.isArray(autoRegions)) return base;
  const manual = base.regions.filter((r) => r.source !== "ocr");
  const incoming = autoRegions
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      ...r,
      enabled: r.enabled !== false,
      source: "ocr",
    }));
  return normalizeCleanup({
    ...base,
    regions: [...manual, ...incoming],
  });
}

export function activeCleanup(value) {
  const c = normalizeCleanup(value);
  return (
    c.autoText ||
    c.crop.top > 0 ||
    c.crop.bottom > 0 ||
    c.crop.left > 0 ||
    c.crop.right > 0 ||
    c.regions.some((r) => r.enabled)
  );
}

export function cleanupSignature(value) {
  const c = normalizeCleanup(value);
  if (!activeCleanup(c)) return "";
  const active = c.regions
    .filter((r) => r.enabled)
    .map((r) => {
      const parts = [
        ...[r.x, r.y, r.w, r.h].map((v) => Math.round(v * 10000)),
        r.source === "ocr" ? 1 : 0,
      ];
      if (r.fill !== "auto" || r.bgColor) {
        parts.push(r.fill, r.bgColor);
      }
      return parts.join(",");
    })
    .join(";");
  const crop = [c.crop.top, c.crop.bottom, c.crop.left, c.crop.right]
    .map((v) => Math.round(v * 10000))
    .join(",");
  const auto = c.autoText ? "auto:" + parseWhitelist(c.whitelist).join(",") : "";
  const base = auto ? `${crop}|${active}|${auto}` : `${crop}|${active}`;
  return c.inpaintMode === "smart" ? `${base}|smart` : base;
}

function cropRects(c, w, h) {
  const rects = [];
  const top = Math.round(c.crop.top * h);
  const bottom = Math.round(c.crop.bottom * h);
  const left = Math.round(c.crop.left * w);
  const right = Math.round(c.crop.right * w);
  if (top > 0) rects.push([0, 0, w, top, false, "crop", ""]);
  if (bottom > 0) rects.push([0, h - bottom, w, bottom, false, "crop", ""]);
  if (left > 0) rects.push([0, 0, left, h, false, "crop", ""]);
  if (right > 0) rects.push([w - right, 0, right, h, false, "crop", ""]);
  return rects;
}

function toPixelRect(r, w, h) {
  const padX = r.source === "ocr" ? Math.max(3, Math.round(r.h * h * 0.14)) : 2;
  const padY = r.source === "ocr" ? Math.max(3, Math.round(r.h * h * 0.14)) : 2;
  const x = Math.max(0, Math.floor(r.x * w) - padX);
  const y = Math.max(0, Math.floor(r.y * h) - padY);
  const rw = Math.min(w, Math.round((r.x + r.w) * w) + padX) - x;
  const rh = Math.min(h, Math.round((r.y + r.h) * h) + padY) - y;
  if (rw <= 0 || rh <= 0) return null;
  return [x, y, rw, rh, true, r.fill, r.bgColor];
}

function regionRects(cleanup, w, h) {
  const c = normalizeCleanup(cleanup);
  const rects = cropRects(c, w, h);
  for (const r of c.regions) {
    if (!r.enabled) continue;
    const rect = toPixelRect(r, w, h);
    if (rect) rects.push(rect);
  }
  return rects;
}

function sampleBorderColor(ctx, x, y, rw, rh, w, h) {
  const rs = [],
    gs = [],
    bs = [];
  const sampleStrip = (sx, sy, sw, sh, step) => {
    if (sw <= 0 || sh <= 0) return;
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    const total = sw * sh;
    for (let idx = 0; idx < total; idx += step) {
      const o = idx * 4;
      if (data[o + 3] < 20) continue;
      rs.push(data[o]);
      gs.push(data[o + 1]);
      bs.push(data[o + 2]);
    }
  };
  const stepX = Math.max(1, Math.floor(rw / 24));
  const stepY = Math.max(1, Math.floor(rh / 24));
  const topY = Math.max(0, y - 2);
  const botY = Math.min(h - 1, y + rh + 1);
  const leftX = Math.max(0, x - 2);
  const rightX = Math.min(w - 1, x + rw + 1);
  if (y > 1) sampleStrip(x, topY, rw, 1, stepX);
  if (y + rh < h - 1) sampleStrip(x, botY, rw, 1, stepX);
  if (x > 1) sampleStrip(leftX, y, 1, rh, stepY);
  if (x + rw < w - 1) sampleStrip(rightX, y, 1, rh, stepY);
  if (!rs.length) return "#ffffff";
  const mid = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  return `rgb(${mid(rs)},${mid(gs)},${mid(bs)})`;
}

// Step 1A (Pre-cutout): Neutralize extra info on a copy of the original image so
// AI cutout models and flood-fill background removal never treat old text/logos as foreground.
export function cleanOriginal(source, cleanup, options = {}) {
  const c = normalizeCleanup(cleanup);
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  if (!regionRects(c, w, h).length) return source;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  applyCleanupFill(ctx, w, h, c, options);
  return out;
}

export function applyCleanupFill(ctx, w, h, cleanup, options = {}) {
  const rects = regionRects(cleanup, w, h);
  if (!rects.length) return false;
  const canvasBg =
    typeof options.canvasBg === "string" && HEX_COLOR_RE.test(options.canvasBg)
      ? options.canvasBg
      : "";
  for (const [x, y, rw, rh, tryGradient, fill, bgColor] of rects) {
    ctx.save();
    try {
      if (fill === "color" && HEX_COLOR_RE.test(bgColor)) {
        ctx.fillStyle = bgColor;
        ctx.fillRect(x, y, rw, rh);
        continue;
      }
      if (fill === "bg" && bgColor === "canvas" && canvasBg) {
        ctx.fillStyle = canvasBg;
        ctx.fillRect(x, y, rw, rh);
        continue;
      }
      const repaired =
        tryGradient &&
        typeof ctx.getImageData === "function" &&
        repairGradient(ctx, x, y, rw, rh, w, h);
      if (!repaired) {
        ctx.fillStyle =
          typeof ctx.getImageData === "function"
            ? sampleBorderColor(ctx, x, y, rw, rh, w, h)
            : "#ffffff";
        ctx.fillRect(x, y, rw, rh);
      }
    } finally {
      ctx.restore();
    }
  }
  return true;
}

function alphaClearRects(cleanup, w, h, { keepMode = false } = {}) {
  const c = normalizeCleanup(cleanup);
  if (keepMode) {
    const rects = [];
    for (const r of c.regions) {
      if (!r.enabled) continue;
      if (r.fill === "bg" && r.bgColor === "canvas") {
        const rect = toPixelRect(r, w, h);
        if (rect) rects.push(rect);
      }
    }
    return rects;
  }
  const rects = cropRects(c, w, h);
  for (const r of c.regions) {
    if (!r.enabled) continue;
    const clearToBg =
      r.fill === "bg" || (r.fill === "auto" && c.inpaintMode !== "smart");
    if (!clearToBg) continue;
    const rect = toPixelRect(r, w, h);
    if (rect) rects.push(rect);
  }
  return rects;
}

export function needsCleanupAlpha(cleanup, mode = "ai") {
  const c = normalizeCleanup(cleanup);
  if (!activeCleanup(c)) return false;
  if (mode === "keep") {
    return c.regions.some(
      (r) => r.enabled && r.fill === "bg" && r.bgColor === "canvas",
    );
  }
  if (
    c.crop.top > 0 ||
    c.crop.bottom > 0 ||
    c.crop.left > 0 ||
    c.crop.right > 0
  ) {
    return true;
  }
  return c.regions.some(
    (r) =>
      r.enabled &&
      (r.fill === "bg" || (r.fill === "auto" && c.inpaintMode !== "smart")),
  );
}

// Step 1B (Post-cutout / Pre-trim): Force alpha = 0 across all cropped/background-erased areas
// so no residual text strokes, table borders, or watermark halos survive into centering/shadow,
// revealing the exact canvas background (solid color, radial gradient, or transparent).
export function applyCleanupAlpha(ctx, w, h, cleanup, options = {}) {
  const rects = alphaClearRects(cleanup, w, h, options);
  if (!rects.length) return false;
  for (const [x, y, rw, rh] of rects) ctx.clearRect(x, y, rw, rh);
  return true;
}

function rgbToHex(r, g, b) {
  return (
    "#" +
    [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")
  );
}

function drawCheckerRect(ctx, x, y, w, h, cell = 8) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = "#e2e6ee";
  const x0 = Math.floor(x / cell) * cell;
  const y0 = Math.floor(y / cell) * cell;
  for (let py = y0; py < y + h; py += cell) {
    for (let px = x0; px < x + w; px += cell) {
      if (((px / cell + py / cell) & 1) === 0) {
        ctx.fillRect(px, py, cell, cell);
      }
    }
  }
  ctx.restore();
}

export async function openRegionPicker(
  originalImage,
  initialRegions,
  options = {},
) {
  const mode = options.mode || "ai";
  const keepMode = mode === "keep";
  const canvasBg = HEX_COLOR_RE.test(options.bg || "")
    ? options.bg.toLowerCase()
    : "#ffffff";
  const bgStyle = options.bgStyle || "solid";
  const transparent = options.transparent === true;
  const defaultFill = options.defaultFill || "bg";

  const w = originalImage.naturalWidth || originalImage.width;
  const h = originalImage.naturalHeight || originalImage.height;
  const modal = document.createElement("dialog");
  modal.className = "cleanup-modal";
  modal.setAttribute("aria-label", "框选移除信息");
  const modeOptions = [
    `<option value="bg">${keepMode ? "融入周边背景色" : "变为背景色"}</option>`,
    keepMode ? `<option value="canvas">变为画布背景</option>` : "",
    `<option value="color">指定纯色覆盖</option>`,
    `<option value="inpaint">AI 智能补全（正文压产品）</option>`,
  ].join("");
  modal.innerHTML = `
    <div class="cm-row cm-head">
      <strong>框选移除多余信息</strong>
      <label class="cm-mode">方式
        <select data-fill-mode>${modeOptions}</select>
      </label>
      <span class="cm-color-wrap" data-color-wrap hidden>
        <input type="color" data-fill-color value="${canvasBg}" aria-label="背景颜色">
        <button type="button" data-eyedropper title="在图上点击吸取背景色">吸管取色</button>
      </span>
      <span style="flex:1"></span>
      <label class="cm-check"><input type="checkbox" data-preview checked>预览移除效果</label>
      <button type="button" data-hold-orig>按住看原图</button>
    </div>
    <small class="cm-hint" data-hint>按住左键拖出矩形区域即可移除；点红框左上角 × 可删除，Ctrl+Z 撤销。</small>
    <div class="cm-stage"><canvas></canvas></div>
    <div class="cm-row">
      <button type="button" data-undo>撤销上一框</button>
      <button type="button" data-clear>清空全部</button>
      <span class="cm-count" data-count></span>
      <span style="flex:1"></span>
      <button type="button" data-cancel>取消</button>
      <button type="button" data-save class="blue">应用移除</button>
    </div>`;

  const canvas = modal.querySelector("canvas");
  const fillModeSelect = modal.querySelector("[data-fill-mode]");
  const colorWrap = modal.querySelector("[data-color-wrap]");
  const colorInput = modal.querySelector("[data-fill-color]");
  const eyedropperBtn = modal.querySelector("[data-eyedropper]");
  const previewCheck = modal.querySelector("[data-preview]");
  const holdOrigBtn = modal.querySelector("[data-hold-orig]");
  const hintEl = modal.querySelector("[data-hint]");
  const countEl = modal.querySelector("[data-count]");

  fillModeSelect.value =
    defaultFill === "canvas" && !keepMode ? "bg" : defaultFill;

  const maxSide = 820;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  // Offscreen copy of original image for instant sampling & live preview
  const origBuf = document.createElement("canvas");
  origBuf.width = cw;
  origBuf.height = ch;
  const origCtx = origBuf.getContext("2d", { willReadFrequently: true });
  origCtx.drawImage(originalImage, 0, 0, cw, ch);

  // Offscreen canvas background preview (matches current bg + bgStyle)
  const bgBuf = document.createElement("canvas");
  bgBuf.width = cw;
  bgBuf.height = ch;
  const bgCtx = bgBuf.getContext("2d");
  if (!transparent) {
    const bgSide = Math.max(cw, ch);
    bgCtx.save();
    bgCtx.translate((cw - bgSide) / 2, (ch - bgSide) / 2);
    drawBackground(bgCtx, bgSide, canvasBg, bgStyle);
    bgCtx.restore();
  }

  let regions = normalizeCleanup({ regions: initialRegions }).regions;
  let drag = null;
  let pickingColor = false;
  let holdingOriginal = false;
  let result = null;

  function syncModeUI() {
    const m = fillModeSelect.value;
    colorWrap.hidden = m !== "color";
    if (m !== "color") pickingColor = false;
    eyedropperBtn.setAttribute("aria-pressed", String(pickingColor));
    canvas.classList.toggle("is-eyedropper", pickingColor);
    hintEl.textContent = pickingColor
      ? "点击图片上的任意背景位置，吸取该处背景颜色。"
      : m === "inpaint"
        ? "框选压在产品表面的文字/瑕疵，应用后将由 AI 智能修补纹理。"
        : keepMode && m === "bg"
          ? "按住左键框选区域，移除后自动融入周围背景色；若周边复杂可改选「指定纯色覆盖」。"
          : "按住左键框选区域，移除后自动变为背景色；点框左上角 × 可删除。";
  }

  function badgeHit(x, y) {
    for (let i = regions.length - 1; i >= 0; i--) {
      const r = regions[i];
      if (!r.enabled) continue;
      const bx = r.x * cw;
      const by = Math.max(0, r.y * ch - 18);
      if (
        x * cw >= bx - 2 &&
        x * cw <= bx + 30 &&
        y * ch >= by - 2 &&
        y * ch <= by + 20
      ) {
        return i;
      }
    }
    return -1;
  }

  function draw() {
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(origBuf, 0, 0);

    const showPreview = previewCheck.checked && !holdingOriginal;
    if (showPreview) {
      for (const r of regions) {
        if (!r.enabled) continue;
        if (r.fill === "inpaint") continue;
        const rx = Math.max(0, Math.floor(r.x * cw));
        const ry = Math.max(0, Math.floor(r.y * ch));
        const rw = Math.min(cw, Math.round((r.x + r.w) * cw)) - rx;
        const rh = Math.min(ch, Math.round((r.y + r.h) * ch)) - ry;
        if (rw <= 0 || rh <= 0) continue;

        if (r.fill === "color" && HEX_COLOR_RE.test(r.bgColor)) {
          ctx.fillStyle = r.bgColor;
          ctx.fillRect(rx, ry, rw, rh);
        } else if (
          (!keepMode && (r.fill === "bg" || r.fill === "auto")) ||
          (r.fill === "bg" && r.bgColor === "canvas")
        ) {
          if (transparent) {
            drawCheckerRect(ctx, rx, ry, rw, rh);
          } else {
            ctx.drawImage(bgBuf, rx, ry, rw, rh, rx, ry, rw, rh);
          }
        } else {
          const repaired = repairGradient(ctx, rx, ry, rw, rh, cw, ch);
          if (!repaired) {
            ctx.fillStyle = sampleBorderColor(ctx, rx, ry, rw, rh, cw, ch);
            ctx.fillRect(rx, ry, rw, rh);
          }
        }
      }
    }

    if (!holdingOriginal) {
      regions.forEach((r, i) => {
        if (!r.enabled) return;
        const rx = r.x * cw;
        const ry = r.y * ch;
        const rw = r.w * cw;
        const rh = r.h * ch;
        const isInpaint = r.fill === "inpaint";
        const stroke = isInpaint ? "#405cf4" : "#dc2626";
        if (!showPreview || isInpaint) {
          ctx.fillStyle = isInpaint
            ? "rgba(64, 92, 244, 0.22)"
            : "rgba(220, 38, 38, 0.2)";
          ctx.fillRect(rx, ry, rw, rh);
        }
        ctx.strokeStyle = stroke;
        ctx.lineWidth = showPreview && !isInpaint ? 1.5 : 2;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
        const by = Math.max(0, ry - 18);
        ctx.fillStyle = stroke;
        ctx.fillRect(rx, by, 28, 18);
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold 11px sans-serif";
        ctx.fillText(`${i + 1} ×`, rx + 4, by + 13);
      });
    }

    if (drag) {
      const rx = Math.min(drag.x0, drag.x1) * cw;
      const ry = Math.min(drag.y0, drag.y1) * ch;
      const rw = Math.abs(drag.x1 - drag.x0) * cw;
      const rh = Math.abs(drag.y1 - drag.y0) * ch;
      ctx.fillStyle = "rgba(64, 92, 244, 0.2)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#405cf4";
      ctx.lineWidth = 2;
      ctx.strokeRect(rx, ry, rw, rh);
    }

    const activeCount = regions.filter((r) => r.enabled).length;
    countEl.textContent = activeCount ? `已选 ${activeCount} 处区域` : "";
    modal.querySelector("[data-undo]").disabled = !regions.length;
    modal.querySelector("[data-clear]").disabled = !regions.length;
  }

  function pt(e) {
    const rect = canvas.getBoundingClientRect();
    return [
      clamp((e.clientX - rect.left) / rect.width),
      clamp((e.clientY - rect.top) / rect.height),
    ];
  }

  function samplePointColor(x, y) {
    const px = Math.max(0, Math.min(cw - 1, Math.round(x * cw)));
    const py = Math.max(0, Math.min(ch - 1, Math.round(y * ch)));
    const sx = Math.max(0, px - 1);
    const sy = Math.max(0, py - 1);
    const sw = Math.min(cw, px + 2) - sx;
    const sh = Math.min(ch, py + 2) - sy;
    const data = origCtx.getImageData(sx, sy, sw, sh).data;
    const rs = [],
      gs = [],
      bs = [];
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 20) continue;
      rs.push(data[i]);
      gs.push(data[i + 1]);
      bs.push(data[i + 2]);
    }
    if (!rs.length) return canvasBg;
    const mid = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
    return rgbToHex(mid(rs), mid(gs), mid(bs));
  }

  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    const [x, y] = pt(e);
    if (pickingColor) {
      colorInput.value = samplePointColor(x, y);
      pickingColor = false;
      syncModeUI();
      draw();
      return;
    }
    const hit = badgeHit(x, y);
    if (hit >= 0) {
      regions.splice(hit, 1);
      draw();
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    drag = { x0: x, y0: y, x1: x, y1: y };
    draw();
  };
  canvas.onpointermove = (e) => {
    const [x, y] = pt(e);
    if (drag) {
      drag.x1 = x;
      drag.y1 = y;
      draw();
      return;
    }
    if (!pickingColor) {
      canvas.style.cursor = badgeHit(x, y) >= 0 ? "pointer" : "crosshair";
    }
  };
  canvas.onpointerup = () => {
    if (!drag) return;
    const x = Math.min(drag.x0, drag.x1);
    const y = Math.min(drag.y0, drag.y1);
    const rw = Math.abs(drag.x1 - drag.x0);
    const rh = Math.abs(drag.y1 - drag.y0);
    drag = null;
    if (rw >= 0.008 && rh >= 0.008) {
      const m = fillModeSelect.value;
      const region = {
        x,
        y,
        w: rw,
        h: rh,
        enabled: true,
        source: "box",
        fill: m === "canvas" ? "bg" : m,
        bgColor:
          m === "canvas"
            ? "canvas"
            : m === "color"
              ? colorInput.value.toLowerCase()
              : "",
        label:
          m === "inpaint"
            ? "AI修复区"
            : m === "color"
              ? `纯色覆盖 ${colorInput.value.toUpperCase()}`
              : m === "canvas"
                ? "画布背景区"
                : "背景消除区",
      };
      regions.push(region);
    }
    draw();
  };

  fillModeSelect.onchange = () => {
    syncModeUI();
    draw();
  };
  eyedropperBtn.onclick = () => {
    pickingColor = !pickingColor;
    syncModeUI();
  };
  previewCheck.onchange = draw;

  const stopHold = () => {
    if (!holdingOriginal) return;
    holdingOriginal = false;
    draw();
  };
  holdOrigBtn.onpointerdown = () => {
    holdingOriginal = true;
    draw();
  };
  holdOrigBtn.onpointerup = stopHold;
  holdOrigBtn.onpointerleave = stopHold;
  holdOrigBtn.onpointercancel = stopHold;

  modal.onkeydown = (e) => {
    if (drag) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (regions.length) {
        regions.pop();
        draw();
      }
    } else if (
      (e.key === "Backspace" || e.key === "Delete") &&
      e.target.tagName !== "INPUT" &&
      e.target.tagName !== "SELECT"
    ) {
      if (regions.length) {
        e.preventDefault();
        regions.pop();
        draw();
      }
    }
  };

  modal.querySelector("[data-undo]").onclick = () => {
    regions.pop();
    draw();
  };
  modal.querySelector("[data-clear]").onclick = () => {
    regions = [];
    draw();
  };
  modal.querySelector("[data-cancel]").onclick = () => modal.close();
  modal.querySelector("[data-save]").onclick = () => {
    result = regions;
    modal.close();
  };

  document.body.append(modal);
  syncModeUI();
  draw();
  modal.showModal();
  return new Promise((resolve) => {
    modal.onclose = () => {
      origBuf.width = 0;
      bgBuf.width = 0;
      canvas.width = 0;
      modal.remove();
      resolve(result);
    };
  });
}

export function setupCleanup(
  container,
  getOriginal,
  scanText,
  refresh,
  getContext = null,
) {
  let state = { ...defaultCleanup(), inpaintMode: "smart" };
  let scanning = false;
  let modelBusy = false;
  container.innerHTML = `
    <details class="panel-group cleanup-panel">
      <summary>原图清理 <small data-cleanup-badge>未启用</small></summary>
      <div class="panel-body">
        <div class="cleanup-actions">
          <button type="button" data-scan>自动去字</button>
          <button type="button" data-pick>框选区域</button>
        </div>
        <div class="cleanup-auto">
          <label><input type="checkbox" data-auto-text>批量自动清除原图文字</label>
          <input type="text" data-whitelist placeholder="保留词（逗号分隔），如 CIKR, PA66" aria-label="保留词（逗号分隔）">
        </div>
        <label>修复模式
          <select data-inpaint-mode>
            <option value="smart">智能修复（默认最佳）</option>
            <option value="fast">快速填补（纯色/梯度）</option>
          </select>
        </label>
        <div class="cleanup-quick">
          <button type="button" data-corner>+ 右上角标</button>
          <button type="button" data-top>+ 顶部40%</button>
          <button type="button" data-reset>清空</button>
        </div>
        <details class="cleanup-crop">
          <summary>四边裁切</summary>
          <div class="cleanup-crop-grid">
            <label>上 %<input type="range" data-crop="top" min="0" max="60" value="0"><span>0%</span></label>
            <label>下 %<input type="range" data-crop="bottom" min="0" max="60" value="0"><span>0%</span></label>
            <label>左 %<input type="range" data-crop="left" min="0" max="60" value="0"><span>0%</span></label>
            <label>右 %<input type="range" data-crop="right" min="0" max="60" value="0"><span>0%</span></label>
          </div>
        </details>
        <div class="cleanup-list" hidden></div>
        <span role="status" class="panel-note"></span>
        <details class="subtle-more" data-inpaint-box>
          <summary>手动导入 Web 离线模型</summary>
          <div class="subtle-more-body">
            <div class="cleanup-inpaint-actions">
              <button type="button" data-det-load>导入 DBNet (.onnx)</button>
              <button type="button" data-det-remove hidden>移除</button>
              <input type="file" data-det-file accept=".onnx" hidden aria-label="载入 PaddleOCR DBNet 文字检测模型">
            </div>
            <small data-det-status></small>
            <div class="cleanup-inpaint-actions">
              <button type="button" data-inpaint-load>导入修复模型 (.onnx)</button>
              <button type="button" data-inpaint-remove hidden>移除</button>
              <input type="file" data-inpaint-file accept=".onnx" hidden aria-label="载入本地 AI 修复模型">
            </div>
            <small data-inpaint-status></small>
          </div>
        </details>
      </div>
    </details>`;

  const cleanupBadge = container.querySelector("[data-cleanup-badge]");
  const scanBtn = container.querySelector("[data-scan]");
  const pickBtn = container.querySelector("[data-pick]");
  const autoTextInput = container.querySelector("[data-auto-text]");
  const whitelistInput = container.querySelector("[data-whitelist]");
  const detLoadBtn = container.querySelector("[data-det-load]");
  const detRemoveBtn = container.querySelector("[data-det-remove]");
  const detFileInput = container.querySelector("[data-det-file]");
  const detStatus = container.querySelector("[data-det-status]");
  const inpaintModeSelect = container.querySelector("[data-inpaint-mode]");
  const inpaintBox = container.querySelector("[data-inpaint-box]");
  const inpaintLoadBtn = container.querySelector("[data-inpaint-load]");
  const inpaintRemoveBtn = container.querySelector("[data-inpaint-remove]");
  const inpaintFileInput = container.querySelector("[data-inpaint-file]");
  const inpaintStatus = container.querySelector("[data-inpaint-status]");
  const cornerBtn = container.querySelector("[data-corner]");
  const topBtn = container.querySelector("[data-top]");
  const resetBtn = container.querySelector("[data-reset]");
  const list = container.querySelector(".cleanup-list");
  const status = container.querySelector("[role=status]");
  const cropInputs = [...container.querySelectorAll("[data-crop]")];

  function canReset() {
    return (
      activeCleanup(state) ||
      !!state.whitelist.trim() ||
      state.inpaintMode !== "fast"
    );
  }

  async function refreshDetStatus(extraMessage = "") {
    const info = await getTextDetModelInfo();
    detRemoveBtn.hidden = !info.ready;
    if (info.ready) {
      const sizeMiB = (info.bytes / 1048576).toFixed(1);
      const dev =
        info.device === "webgpu"
          ? "WebGPU"
          : info.device === "wasm"
            ? "WASM CPU"
            : "已就绪";
      detStatus.textContent = [
        extraMessage,
        `DBNet 文字检测：${info.name}（${sizeMiB} MiB · ${dev}）`,
      ]
        .filter(Boolean)
        .join(" · ");
    } else {
      detStatus.textContent =
        extraMessage ||
        "文字检测：内置 Tesseract（可选载入 PaddleOCR v4/v5 DBNet .onnx ~4.5MB，大幅提升斜排/艺术字/反白水印召回）";
    }
  }

  async function refreshModelStatus(extraMessage = "") {
    const info = await getInpaintModelInfo();
    inpaintRemoveBtn.hidden = !info.ready;
    if (info.ready) {
      const sizeMiB = (info.bytes / 1048576).toFixed(1);
      const dev =
        info.device === "webgpu"
          ? "WebGPU"
          : info.device === "wasm"
            ? "WASM CPU"
            : "已就绪";
      inpaintStatus.textContent = [
        extraMessage,
        `AI 模型：${info.name}（${sizeMiB} MiB · ${dev}）`,
      ]
        .filter(Boolean)
        .join(" · ");
    } else {
      inpaintStatus.textContent =
        extraMessage ||
        "当前：离线结构扩散修复（开箱即用，推荐载入 MI-GAN-512 ~28MB 或 LaMa .onnx）";
    }
  }

  function renderUI() {
    autoTextInput.checked = state.autoText;
    if (whitelistInput.value !== state.whitelist) {
      whitelistInput.value = state.whitelist;
    }
    inpaintModeSelect.value = state.inpaintMode;
    inpaintBox.hidden = state.inpaintMode !== "smart";
    for (const input of cropInputs) {
      const k = input.dataset.crop;
      const pct = Math.round(state.crop[k] * 100);
      input.value = pct;
      input.nextElementSibling.textContent = pct + "%";
    }
    list.replaceChildren();
    list.hidden = !state.regions.length;
    state.regions.forEach((r, i) => {
      const row = document.createElement("div");
      row.className = "cleanup-item";
      const tag =
        r.fill === "bg"
          ? r.bgColor === "canvas"
            ? "画布"
            : "背景"
          : r.fill === "color"
            ? "纯色"
            : r.fill === "inpaint"
              ? "AI修"
              : r.source === "ocr"
                ? "文字"
                : "框选";
      const desc = r.label || `${Math.round(r.w * 100)}%×${Math.round(r.h * 100)}%`;
      row.innerHTML = `<label><input type="checkbox"><span></span></label><button type="button" aria-label="删除">×</button>`;
      const cb = row.querySelector("input");
      cb.checked = r.enabled;
      cb.onchange = () => {
        r.enabled = cb.checked;
        resetBtn.disabled = !canReset();
        syncStatus();
        refresh();
      };
      row.querySelector("span").textContent = `[${tag}] ${desc}`;
      row.querySelector("button").onclick = () => {
        state.regions.splice(i, 1);
        renderUI();
        refresh();
      };
      list.append(row);
    });
    resetBtn.disabled = !canReset();
    syncStatus();
  }

  function syncStatus() {
    const enabledCount = state.regions.filter((r) => r.enabled).length;
    const cropped = Object.values(state.crop).some((v) => v > 0);
    const whitelistCount = parseWhitelist(state.whitelist).length;
    if (!state.autoText && !enabledCount && !cropped) {
      status.textContent = "";
      if (cleanupBadge) cleanupBadge.textContent = "未启用";
      return;
    }
    if (cleanupBadge) {
      const tags = [];
      if (state.autoText) tags.push("自动去字");
      if (enabledCount) tags.push(`${enabledCount}处`);
      if (cropped) tags.push("裁切");
      cleanupBadge.textContent = tags.join(" · ");
    }
    const parts = [];
    if (state.autoText) {
      parts.push(
        whitelistCount
          ? `已启用逐张自动去字（保留 ${whitelistCount} 个关键词）`
          : "已启用逐张自动去字",
      );
    }
    if (cropped) parts.push("已启用裁边");
    if (enabledCount) {
      const { bgRegions, inpaintRegions } = splitCleanupRegions(state);
      const segs = [];
      if (bgRegions.length) segs.push(`已消除 ${bgRegions.length} 处为背景色`);
      if (inpaintRegions.length)
        segs.push(`已智能修复 ${inpaintRegions.length} 处`);
      parts.push(segs.join("、") || `已屏蔽 ${enabledCount} 处区域`);
    }
    status.textContent = parts.join(" · ") + "（抠图前优先执行）";
  }

  autoTextInput.onchange = () => {
    state.autoText = autoTextInput.checked;
    resetBtn.disabled = !canReset();
    syncStatus();
    refresh();
  };

  whitelistInput.oninput = () => {
    state.whitelist = whitelistInput.value;
    resetBtn.disabled = !canReset();
    syncStatus();
    refresh();
  };

  inpaintModeSelect.onchange = () => {
    state.inpaintMode =
      inpaintModeSelect.value === "smart" ? "smart" : "fast";
    inpaintBox.hidden = state.inpaintMode !== "smart";
    resetBtn.disabled = !canReset();
    syncStatus();
    if (state.inpaintMode === "smart") refreshModelStatus();
    refresh();
  };

  inpaintLoadBtn.onclick = () => {
    if (modelBusy) return;
    inpaintFileInput.click();
  };

  inpaintFileInput.onchange = async () => {
    const [file] = inpaintFileInput.files;
    inpaintFileInput.value = "";
    if (!file || modelBusy) return;
    modelBusy = true;
    inpaintLoadBtn.disabled = true;
    inpaintRemoveBtn.disabled = true;
    inpaintStatus.textContent = "正在载入并缓存 AI 修复模型…";
    try {
      const { warning } = await loadInpaintModel(file);
      await refreshModelStatus(warning || "已载入并缓存");
      refresh();
    } catch (e) {
      inpaintStatus.textContent = "载入失败：" + (e.message || "请重试");
    } finally {
      modelBusy = false;
      inpaintLoadBtn.disabled = false;
      inpaintRemoveBtn.disabled = false;
    }
  };

  inpaintRemoveBtn.onclick = async () => {
    if (modelBusy) return;
    modelBusy = true;
    inpaintLoadBtn.disabled = true;
    inpaintRemoveBtn.disabled = true;
    try {
      await removeInpaintModel();
      await refreshModelStatus("已移除模型，回退至离线结构扩散修复");
      refresh();
    } finally {
      modelBusy = false;
      inpaintLoadBtn.disabled = false;
      inpaintRemoveBtn.disabled = false;
    }
  };

  let detBusy = false;
  detLoadBtn.onclick = () => {
    if (detBusy) return;
    detFileInput.click();
  };

  detFileInput.onchange = async () => {
    const [file] = detFileInput.files;
    detFileInput.value = "";
    if (!file || detBusy) return;
    detBusy = true;
    detLoadBtn.disabled = true;
    detRemoveBtn.disabled = true;
    detStatus.textContent = "正在载入并校验 DBNet 文字检测模型…";
    try {
      const { warning } = await loadTextDetModel(file);
      await refreshDetStatus(warning || "已载入并缓存");
    } catch (e) {
      detStatus.textContent = "载入失败：" + (e.message || "请重试");
    } finally {
      detBusy = false;
      detLoadBtn.disabled = false;
      detRemoveBtn.disabled = false;
    }
  };

  detRemoveBtn.onclick = async () => {
    if (detBusy) return;
    detBusy = true;
    detLoadBtn.disabled = true;
    detRemoveBtn.disabled = true;
    try {
      await removeTextDetModel();
      await refreshDetStatus("已移除 DBNet 模型，当前使用内置 Tesseract");
    } finally {
      detBusy = false;
      detLoadBtn.disabled = false;
      detRemoveBtn.disabled = false;
    }
  };

  refreshDetStatus();
  refreshModelStatus();

  for (const input of cropInputs) {
    input.oninput = () => {
      const k = input.dataset.crop;
      state.crop[k] = Number(input.value) / 100;
      state = normalizeCleanup(state);
      renderUI();
      refresh();
    };
  }

  scanBtn.onclick = async () => {
    if (scanning) return;
    scanning = true;
    scanBtn.disabled = true;
    status.textContent = "正在识别原图文字（首次需加载字库）…";
    try {
      const img = await getOriginal();
      const c = document.createElement("canvas");
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const k = Math.min(1, 1400 / Math.max(w, h));
      c.width = Math.max(1, Math.round(w * k));
      c.height = Math.max(1, Math.round(h * k));
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const found = await scanText(c);
      c.width = 0;
      // Keep manual boxes, replace previous OCR boxes with freshly detected ones
      const manual = state.regions.filter((r) => r.source !== "ocr");
      const ocrRegions = filterOcrRegions(found, state.whitelist);
      const skipped = found.length - ocrRegions.length;
      state = normalizeCleanup({
        ...state,
        regions: [...manual, ...ocrRegions],
      });
      renderUI();
      if (!found.length) {
        status.textContent = "未检测到原图文字，可手动框选多余区域。";
      } else if (!ocrRegions.length) {
        status.textContent = `检测到 ${found.length} 处文字，均匹配保留词已跳过。`;
      } else {
        status.textContent =
          `已自动识别并清除 ${ocrRegions.length} 处文字` +
          (skipped
            ? `（已按保留词跳过 ${skipped} 处）。`
            : "（可取消勾选保留本体印字）。");
      }
      refresh();
    } catch (e) {
      status.textContent = "文字识别失败：" + (e.message || "请重试");
    } finally {
      scanning = false;
      scanBtn.disabled = false;
    }
  };

  pickBtn.onclick = async () => {
    try {
      const img = await getOriginal();
      const ctx = typeof getContext === "function" ? getContext() : {};
      const updated = await openRegionPicker(img, state.regions, {
        ...ctx,
        defaultFill: "bg",
      });
      if (updated) {
        state = normalizeCleanup({ ...state, regions: updated });
        renderUI();
        refresh();
      }
    } catch (e) {
      status.textContent = e.message || "无法打开原图框选";
    }
  };

  cornerBtn.onclick = () => {
    state = normalizeCleanup({
      ...state,
      regions: [
        ...state.regions,
        {
          x: 0.78,
          y: 0.02,
          w: 0.2,
          h: 0.14,
          enabled: true,
          source: "box",
          fill: "bg",
          label: "右上角标区",
        },
      ],
    });
    renderUI();
    refresh();
  };

  topBtn.onclick = () => {
    state = normalizeCleanup({
      ...state,
      crop: { ...state.crop, top: 0.41 },
    });
    renderUI();
    refresh();
  };

  resetBtn.onclick = () => {
    state = defaultCleanup();
    renderUI();
    refresh();
  };

  renderUI();
  return {
    get: () => normalizeCleanup(state),
    set(value) {
      state = normalizeCleanup(value);
      renderUI();
    },
    async refreshModels() {
      await Promise.all([refreshModelStatus(), refreshDetStatus()]);
    },
  };
}
