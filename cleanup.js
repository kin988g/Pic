import { repairGradient } from "./repair.js";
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
          return {
            x,
            y,
            w,
            h,
            enabled: r.enabled !== false,
            source: r.source === "ocr" ? "ocr" : "box",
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
    .map((r) =>
      [
        ...[r.x, r.y, r.w, r.h].map((v) => Math.round(v * 10000)),
        r.source === "ocr" ? 1 : 0,
      ].join(","),
    )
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
  if (top > 0) rects.push([0, 0, w, top, false]);
  if (bottom > 0) rects.push([0, h - bottom, w, bottom, false]);
  if (left > 0) rects.push([0, 0, left, h, false]);
  if (right > 0) rects.push([w - right, 0, right, h, false]);
  return rects;
}

function regionRects(cleanup, w, h) {
  const c = normalizeCleanup(cleanup);
  const rects = cropRects(c, w, h);
  for (const r of c.regions) {
    if (!r.enabled) continue;
    const padX = r.source === "ocr" ? Math.max(3, Math.round(r.h * h * 0.14)) : 2;
    const padY = r.source === "ocr" ? Math.max(3, Math.round(r.h * h * 0.14)) : 2;
    const x = Math.max(0, Math.floor(r.x * w) - padX);
    const y = Math.max(0, Math.floor(r.y * h) - padY);
    const rw = Math.min(w, Math.round((r.x + r.w) * w) + padX) - x;
    const rh = Math.min(h, Math.round((r.y + r.h) * h) + padY) - y;
    if (rw > 0 && rh > 0) rects.push([x, y, rw, rh, true]);
  }
  return rects;
}

function sampleBorderColor(ctx, x, y, rw, rh, w, h) {
  const rs = [],
    gs = [],
    bs = [];
  const add = (px, py) => {
    const d = ctx.getImageData(px, py, 1, 1).data;
    if (d[3] < 20) return;
    rs.push(d[0]);
    gs.push(d[1]);
    bs.push(d[2]);
  };
  const stepX = Math.max(1, Math.floor(rw / 12));
  const stepY = Math.max(1, Math.floor(rh / 12));
  const topY = Math.max(0, y - 2);
  const botY = Math.min(h - 1, y + rh + 1);
  const leftX = Math.max(0, x - 2);
  const rightX = Math.min(w - 1, x + rw + 1);
  for (let px = x; px < x + rw; px += stepX) {
    if (y > 1) add(px, topY);
    if (y + rh < h - 1) add(px, botY);
  }
  for (let py = y; py < y + rh; py += stepY) {
    if (x > 1) add(leftX, py);
    if (x + rw < w - 1) add(rightX, py);
  }
  if (!rs.length) return "#ffffff";
  const mid = (arr) => arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)];
  return `rgb(${mid(rs)},${mid(gs)},${mid(bs)})`;
}

// Step 1A (Pre-cutout): Neutralize extra info on a copy of the original image so
// AI cutout models and flood-fill background removal never treat old text/logos as foreground.
export function cleanOriginal(source, cleanup) {
  const c = normalizeCleanup(cleanup);
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  if (!regionRects(c, w, h).length) return source;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  applyCleanupFill(ctx, w, h, c);
  return out;
}

export function applyCleanupFill(ctx, w, h, cleanup) {
  const rects = regionRects(cleanup, w, h);
  if (!rects.length) return false;
  for (const [x, y, rw, rh, tryGradient] of rects) {
    ctx.save();
    try {
      const repaired =
        tryGradient &&
        w === h &&
        typeof ctx.getImageData === "function" &&
        repairGradient(ctx, x, y, rw, rh, w);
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

// Step 1B (Post-cutout / Pre-trim): Force alpha = 0 across all cropped/masked areas
// so no residual text strokes, table borders, or watermark halos survive into centering/shadow.
// In "smart" inpaint mode, masked regions have been seamlessly reconstructed in-place
// (e.g. text over the product body), so only cropped borders are cleared to transparent.
export function applyCleanupAlpha(ctx, w, h, cleanup) {
  const c = normalizeCleanup(cleanup);
  const rects =
    c.inpaintMode === "smart" ? cropRects(c, w, h) : regionRects(c, w, h);
  if (!rects.length) return false;
  for (const [x, y, rw, rh] of rects) ctx.clearRect(x, y, rw, rh);
  return true;
}

export async function openRegionPicker(originalImage, initialRegions) {
  const w = originalImage.naturalWidth || originalImage.width;
  const h = originalImage.naturalHeight || originalImage.height;
  const modal = document.createElement("dialog");
  modal.className = "cleanup-modal";
  modal.setAttribute("aria-label", "框选多余区域");
  modal.innerHTML = `
    <div class="cm-row">
      <strong>框选要清除的多余信息</strong>
      <small>在原图上按住左键拖出矩形，点击已有红框上的 × 可删除。</small>
    </div>
    <div class="cm-stage"><canvas></canvas></div>
    <div class="cm-row">
      <button type="button" data-undo>撤销上一框</button>
      <button type="button" data-clear>清空全部</button>
      <span style="flex:1"></span>
      <button type="button" data-cancel>取消</button>
      <button type="button" data-save class="blue">应用清理</button>
    </div>`;
  const canvas = modal.querySelector("canvas");
  const maxSide = 760;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  let regions = structuredClone(initialRegions);
  let drag = null;
  let result = null;

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(originalImage, 0, 0, canvas.width, canvas.height);
    regions.forEach((r, i) => {
      if (!r.enabled) return;
      const rx = r.x * canvas.width;
      const ry = r.y * canvas.height;
      const rw = r.w * canvas.width;
      const rh = r.h * canvas.height;
      ctx.fillStyle = "rgba(220, 38, 38, 0.22)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#dc2626";
      ctx.lineWidth = 2;
      ctx.setLineDash([5, 3]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      // Small badge index
      ctx.fillStyle = "#dc2626";
      ctx.fillRect(rx, Math.max(0, ry - 16), 20, 16);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 11px sans-serif";
      ctx.fillText(String(i + 1), rx + 4, Math.max(12, ry - 4));
    });
    if (drag) {
      const rx = Math.min(drag.x0, drag.x1) * canvas.width;
      const ry = Math.min(drag.y0, drag.y1) * canvas.height;
      const rw = Math.abs(drag.x1 - drag.x0) * canvas.width;
      const rh = Math.abs(drag.y1 - drag.y0) * canvas.height;
      ctx.fillStyle = "rgba(64, 92, 244, 0.22)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = "#405cf4";
      ctx.lineWidth = 2;
      ctx.strokeRect(rx, ry, rw, rh);
    }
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

  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    const [x, y] = pt(e);
    // Click existing box corner badge to delete
    for (let i = regions.length - 1; i >= 0; i--) {
      const r = regions[i];
      if (
        r.enabled &&
        Math.abs(x - r.x) * canvas.width <= 22 &&
        Math.abs(y - r.y) * canvas.height <= 22
      ) {
        regions.splice(i, 1);
        draw();
        return;
      }
    }
    canvas.setPointerCapture(e.pointerId);
    drag = { x0: x, y0: y, x1: x, y1: y };
    draw();
  };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    [drag.x1, drag.y1] = pt(e);
    draw();
  };
  canvas.onpointerup = (e) => {
    if (!drag) return;
    const x = Math.min(drag.x0, drag.x1);
    const y = Math.min(drag.y0, drag.y1);
    const rw = Math.abs(drag.x1 - drag.x0);
    const rh = Math.abs(drag.y1 - drag.y0);
    drag = null;
    if (rw >= 0.01 && rh >= 0.01) {
      regions.push({
        x,
        y,
        w: rw,
        h: rh,
        enabled: true,
        source: "box",
        label: "手动屏蔽区",
      });
    }
    draw();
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
  draw();
  modal.showModal();
  return new Promise((resolve) => {
    modal.onclose = () => {
      modal.remove();
      resolve(result);
    };
  });
}

export function setupCleanup(container, getOriginal, scanText, refresh) {
  let state = defaultCleanup();
  let scanning = false;
  let modelBusy = false;
  container.innerHTML = `
    <strong>① 清理原图多余信息（预处理）</strong>
    <small>先清除原图文字、旧 Logo、表格或杂边，再进入抠图、居中与模板排版。</small>
    <div class="cleanup-actions">
      <button type="button" data-scan>自动识别并清除原图文字</button>
      <button type="button" data-pick>在原图框选多余区域</button>
    </div>
    <div class="cleanup-auto">
      <label><input type="checkbox" data-auto-text>批量逐张自动清除原图文字</label>
      <input type="text" data-whitelist placeholder="保留词（逗号分隔），如 CIKR, PA66" aria-label="保留词（逗号分隔）">
      <div class="cleanup-inpaint-actions">
        <button type="button" data-det-load>载入 DBNet 文字检测模型 (.onnx)</button>
        <button type="button" data-det-remove hidden>移除检测模型</button>
        <input type="file" data-det-file accept=".onnx" hidden aria-label="载入 PaddleOCR DBNet 文字检测模型">
      </div>
      <small data-det-status>文字检测：内置 Tesseract（可选载入 PaddleOCR v4/v5 DBNet .onnx ~4.5MB，大幅提升斜排/艺术字/反白水印召回）</small>
    </div>
    <div class="cleanup-inpaint">
      <label>擦除填充模式
        <select data-inpaint-mode>
          <option value="fast">快速填补（纯色/梯度）</option>
          <option value="smart">智能修复（结构扩散 / AI ONNX）</option>
        </select>
      </label>
      <div class="cleanup-inpaint-model" data-inpaint-box hidden>
        <div class="cleanup-inpaint-actions">
          <button type="button" data-inpaint-load>载入 AI 修复模型 (.onnx)</button>
          <button type="button" data-inpaint-remove hidden>移除模型</button>
          <input type="file" data-inpaint-file accept=".onnx" hidden aria-label="载入本地 AI 修复模型">
        </div>
        <small data-inpaint-status>当前：离线结构扩散修复（开箱即用，可载入 LaMa / MI-GAN .onnx）</small>
      </div>
    </div>
    <div class="cleanup-quick">
      <button type="button" data-corner>+ 清右上角标</button>
      <button type="button" data-top>+ 清顶部40%图文</button>
      <button type="button" data-reset>清空清理项</button>
    </div>
    <details class="cleanup-crop">
      <summary>四边裁切（切掉旧标题 / 边框 / 水印边）</summary>
      <div class="cleanup-crop-grid">
        <label>上 %<input type="range" data-crop="top" min="0" max="60" value="0"><span>0</span></label>
        <label>下 %<input type="range" data-crop="bottom" min="0" max="60" value="0"><span>0</span></label>
        <label>左 %<input type="range" data-crop="left" min="0" max="60" value="0"><span>0</span></label>
        <label>右 %<input type="range" data-crop="right" min="0" max="60" value="0"><span>0</span></label>
      </div>
    </details>
    <div class="cleanup-list" hidden></div>
    <span role="status" style="color:#59657b;font-size:12px"></span>`;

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
      const tag = r.source === "ocr" ? "文字" : "框选";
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
      return;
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
      parts.push(
        state.inpaintMode === "smart"
          ? `已智能修复 ${enabledCount} 处区域`
          : `已屏蔽 ${enabledCount} 处区域`,
      );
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
      const updated = await openRegionPicker(img, state.regions);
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
