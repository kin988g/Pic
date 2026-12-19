const SAFE_MARGIN_RATIO = 0.0625;
const HEX_RE = /^#[0-9a-f]{6}$/i;

export const DEFAULT_COLLAGE = {
  on: false,
  maxItems: 6,
  gap: 0.03,
  showLabels: true,
  labels: "",
  showNote: true,
  noteText: "Options shown for comparison",
  ink: "#3d4249",
};

const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

export function normalizeCollage(value) {
  const v = value && typeof value === "object" ? value : {};
  return {
    on: v.on === true,
    maxItems: Number.isFinite(v.maxItems)
      ? Math.round(clamp(v.maxItems, 2, 6))
      : DEFAULT_COLLAGE.maxItems,
    gap: Number.isFinite(v.gap)
      ? Number(clamp(v.gap, 0, 0.12).toFixed(4))
      : DEFAULT_COLLAGE.gap,
    showLabels: v.showLabels !== false,
    labels: typeof v.labels === "string" ? v.labels.slice(0, 1024) : "",
    showNote: v.showNote !== false,
    noteText:
      typeof v.noteText === "string"
        ? v.noteText.slice(0, 200)
        : DEFAULT_COLLAGE.noteText,
    ink:
      typeof v.ink === "string" && HEX_RE.test(v.ink)
        ? v.ink
        : DEFAULT_COLLAGE.ink,
  };
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripSkuPrefix(stem, sku) {
  if (typeof sku !== "string" || !sku.trim()) return stem;
  const cleanSku = sku.trim();
  const exact = new RegExp(`^${escapeRegex(cleanSku)}(?:[\\s_\\-.]+|$)`, "i");
  if (exact.test(stem)) return stem.replace(exact, "");
  const parts = cleanSku.split(/[\s_\-.]+/).filter(Boolean);
  if (parts.length > 1) {
    const loose = new RegExp(
      `^${parts.map(escapeRegex).join("[\\s_\\-.]+")}(?:[\\s_\\-.]+|$)`,
      "i",
    );
    if (loose.test(stem)) return stem.replace(loose, "");
  }
  return stem;
}

export function resolveLabels(files, sku = "", customLabels = "") {
  const list = Array.isArray(files) ? files : [];
  const custom =
    typeof customLabels === "string" && customLabels.trim()
      ? customLabels.split(/\r?\n|[,，]/).map((s) => s.trim())
      : [];
  return list.map((file, i) => {
    if (custom[i]) return custom[i];
    const raw = typeof file === "string" ? file : (file?.name ?? "");
    const base = String(raw).split(/[\\/]/).pop() || "";
    const stem = base.replace(/\.[^.]+$/, "").trim();
    const cleaned = stripSkuPrefix(stem, sku)
      .replace(/^[\s_\-.]+|[\s_\-.]+$/g, "")
      .replace(/_+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return cleaned || "#" + (i + 1);
  });
}

function itemDimensions(item) {
  if (Array.isArray(item)) {
    const w = Number(item[0]);
    const h = Number(item[1]);
    return w > 0 && h > 0 ? [w, h] : null;
  }
  if (item && typeof item === "object") {
    const w = Number(item.width ?? item.w);
    const h = Number(item.height ?? item.h);
    return w > 0 && h > 0 ? [w, h] : null;
  }
  return null;
}

export function computeCollageLayout(items, box, gap = DEFAULT_COLLAGE.gap) {
  if (!Array.isArray(items) || !items.length) return [];
  const dims = items.map(itemDimensions).filter(Boolean);
  if (!dims.length) return [];

  const isArr = Array.isArray(box);
  const bx = Number(isArr ? box[0] : (box?.x ?? 0)) || 0;
  const by = Number(isArr ? box[1] : (box?.y ?? 0)) || 0;
  const bw = Math.max(1, Number(isArr ? box[2] : (box?.width ?? box?.w ?? 1)));
  const bh = Math.max(1, Number(isArr ? box[3] : (box?.height ?? box?.h ?? 1)));

  const canvasWidth =
    !isArr && Number.isFinite(box?.canvasSize) && box.canvasSize > 0
      ? box.canvasSize
      : !isArr && Number.isFinite(box?.canvasWidth) && box.canvasWidth > 0
        ? box.canvasWidth
        : Math.max(bw, bx * 2 + bw);

  const safeMargin = canvasWidth * SAFE_MARGIN_RATIO;
  const safeLeft = safeMargin;
  const safeRight = canvasWidth - safeMargin;
  const maxSafeW = Math.max(1, safeRight - safeLeft);
  const availW = Math.min(bw, maxSafeW);
  const clampedLeft = clamp(bx, safeLeft, safeRight - availW);

  const n = dims.length;
  const gapRatio = Number.isFinite(gap) ? clamp(gap, 0, 0.12) : DEFAULT_COLLAGE.gap;
  const rawGapPx = gapRatio * canvasWidth;
  const gapPx = n > 1 ? Math.min(rawGapPx, (availW * 0.8) / (n - 1)) : 0;
  const totalGap = gapPx * (n - 1);

  const ratios = dims.map(([w, h]) => w / h);
  const sumRatio = ratios.reduce((acc, r) => acc + r, 0);
  const maxHByWidth = (availW - totalGap) / sumRatio;
  const rowH = Math.max(1, Math.min(bh, maxHByWidth));
  const totalW = rowH * sumRatio + totalGap;
  const startX = clampedLeft + (availW - totalW) / 2;
  const align = !isArr && box?.align === "bottom" ? "bottom" : "center";
  const rowY = align === "bottom" ? by + bh - rowH : by + (bh - rowH) / 2;

  let cursor = startX;
  return ratios.map((r) => {
    const w = rowH * r;
    const rect = [cursor, rowY, w, rowH];
    cursor += w + gapPx;
    return rect;
  });
}

function relativeLuminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function resolveInk(ink, bg, bgStyle) {
  let bgHex = "";
  if (bgStyle === "radial-dark") bgHex = "#1e2025";
  else if (bgStyle === "radial-light") bgHex = "#e9edf2";
  else if (typeof bg === "string" && HEX_RE.test(bg)) bgHex = bg;
  if (!bgHex) return ink;
  if (contrastRatio(ink, bgHex) >= 3) return ink;
  return relativeLuminance(bgHex) < 0.42 ? "#e6eaf2" : "#2b3038";
}

export function drawCollageLabels(ctx, s, placements, labels, opts = {}) {
  const cfg = normalizeCollage(opts);
  const ink = resolveInk(cfg.ink, opts?.bg, opts?.bgStyle);
  const note = cfg.showNote ? cfg.noteText.trim() : "";
  const list = Array.isArray(placements) ? placements : [];
  if ((!cfg.showLabels || !list.length) && !note) return;

  const noteSize = Math.max(11, Math.round(s * 0.021));
  const noteY = s - Math.round(s * 0.042);

  ctx.save();
  try {
    if (cfg.showLabels && list.length) {
      const bottomY = Math.max(...list.map(([, y, , h]) => y + h));
      const safeLeft = s * SAFE_MARGIN_RATIO;
      const safeRight = s * (1 - SAFE_MARGIN_RATIO);
      const slots = list.map(([x, , w], i) => {
        const cx = x + w / 2;
        const leftBound =
          i === 0
            ? Math.min(x, safeLeft)
            : (list[i - 1][0] + list[i - 1][2] + x) / 2;
        const rightBound =
          i === list.length - 1
            ? Math.max(x + w, safeRight)
            : (x + w + list[i + 1][0]) / 2;
        const maxW = Math.max(
          16,
          Math.min(cx - leftBound, rightBound - cx) * 2 - s * 0.008,
        );
        return { cx, maxW, text: String(labels?.[i] ?? "").trim() };
      });

      let labelSize = Math.max(
        12,
        Math.round(s * (list.length >= 5 ? 0.022 : 0.025)),
      );
      const minLabelSize = Math.max(11, Math.round(s * 0.015));
      if (typeof ctx.measureText === "function") {
        while (labelSize > minLabelSize) {
          ctx.font = `600 ${labelSize}px "Segoe UI", system-ui, sans-serif`;
          const fits = slots.every(
            (slot) =>
              !slot.text || ctx.measureText(slot.text).width <= slot.maxW,
          );
          if (fits) break;
          labelSize--;
        }
      }

      const maxLabelY = note
        ? noteY - Math.round(noteSize * 1.75)
        : s - Math.round(s * 0.035);
      const labelY = Math.min(
        maxLabelY,
        Math.max(labelSize, bottomY + Math.round(s * 0.036)),
      );

      ctx.fillStyle = ink;
      ctx.font = `600 ${labelSize}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const slot of slots) {
        if (!slot.text) continue;
        ctx.fillText(slot.text, slot.cx, labelY, slot.maxW);
      }
    }

    if (note) {
      ctx.save();
      ctx.globalAlpha = 0.78;
      ctx.fillStyle = ink;
      ctx.font = `500 ${noteSize}px "Segoe UI", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(note, s / 2, noteY, s * (1 - 2 * SAFE_MARGIN_RATIO));
      ctx.restore();
    }
  } finally {
    ctx.restore();
  }
}

export function setupCollage(container, refresh) {
  container.innerHTML = `<details class="panel-group collage-panel">
    <summary>多规格拼图 <small></small></summary>
    <div class="panel-body collage-body">
      <label><input type="checkbox" data-collage="on">启用多规格同框拼版</label>
      <div class="collage-fields" hidden>
        <label>最大件数<input type="range" aria-label="最大件数" data-collage="maxItems" min="2" max="6" step="1"><output></output></label>
        <label>横向间距<input type="range" aria-label="横向间距" data-collage="gap" min="0" max="12" step="0.5"><output></output></label>
        <label><input type="checkbox" data-collage="showLabels">显示变体规格标签</label>
        <label class="collage-stack"><span>自定义标签（逗号或换行分隔，留空自动提取）</span><textarea rows="2" data-collage="labels" placeholder="例：M90, M100, M110"></textarea></label>
        <label><input type="checkbox" data-collage="showNote">显示底部对比声明</label>
        <label class="collage-stack"><span>对比声明文字</span><input type="text" data-collage="noteText" maxlength="200" placeholder="Options shown for comparison"></label>
        <label>标签与声明颜色<input type="color" data-collage="ink"></label>
        <small>当前商品含 2 张及以上图片时生效，自动按等高排布于左右安全边距内。</small>
      </div>
    </div>
  </details>`;

  const details = container.querySelector("details");
  const badge = container.querySelector("summary small");
  const fields = container.querySelector(".collage-fields");
  const byKey = (k) => container.querySelector(`[data-collage="${k}"]`);
  const on = byKey("on");
  const maxItems = byKey("maxItems");
  const gap = byKey("gap");
  const showLabels = byKey("showLabels");
  const labels = byKey("labels");
  const showNote = byKey("showNote");
  const noteText = byKey("noteText");
  const ink = byKey("ink");

  function sync() {
    fields.hidden = !on.checked;
    labels.disabled = !showLabels.checked;
    noteText.disabled = !showNote.checked;
    maxItems.nextElementSibling.value = maxItems.value + " 件";
    gap.nextElementSibling.value = gap.value + "%";
    badge.textContent = on.checked ? `已启用 · 最多 ${maxItems.value} 件` : "未启用";
  }

  function get() {
    return normalizeCollage({
      on: on.checked,
      maxItems: maxItems.valueAsNumber,
      gap: gap.valueAsNumber / 100,
      showLabels: showLabels.checked,
      labels: labels.value,
      showNote: showNote.checked,
      noteText: noteText.value,
      ink: ink.value,
    });
  }

  function set(value) {
    const data = normalizeCollage(value);
    on.checked = data.on;
    maxItems.value = data.maxItems;
    gap.value = Number((data.gap * 100).toFixed(2));
    showLabels.checked = data.showLabels;
    labels.value = data.labels;
    showNote.checked = data.showNote;
    noteText.value = data.noteText;
    ink.value = data.ink;
    if (data.on) details.open = true;
    sync();
  }

  details.oninput = () => {
    sync();
    refresh();
  };

  set();
  return { get, set };
}
