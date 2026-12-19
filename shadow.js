const controls = [
  ["opacity", "浓度", 0, 80, 30],
  ["softness", "柔和度", 0, 100, 50],
  ["offset", "左右偏移", -100, 100, 12],
  ["elevation", "投影延展", 0, 100, 18],
];

const shadowModes = new Set(["flat", "ground"]);

const modeHints = {
  flat: "适合平铺的配件。请先抠图或使用透明图片。透明导出也会保留阴影。",
  ground:
    "适合立式立体零件，沿底部轮廓生成接触暗线与地平面透视投影。透明导出也会保留阴影。",
};

export function normalizeShadow(settings) {
  const result = {
    enabled: settings?.enabled === true,
    mode: shadowModes.has(settings?.mode) ? settings.mode : "flat",
  };
  for (const [key, , min, max, initial] of controls) {
    const v = settings?.[key];
    result[key] = Number.isFinite(v)
      ? Math.round(Math.max(min, Math.min(max, v)))
      : initial;
  }
  return result;
}

export function setupShadow(container, onChange) {
  container.innerHTML = `<details class="panel-group">
    <summary>接触阴影 <small data-shadow-badge>未启用</small></summary>
    <div class="panel-body">
      <label><input type="checkbox">启用阴影</label>
      <div hidden class="panel-sub">
        <label>类型<select aria-label="阴影类型" data-shadow-mode>
          <option value="flat">平铺软影</option>
          <option value="ground">立式接地影</option>
        </select></label>
        ${controls
          .map(
            ([key, label, min, max]) =>
              `<label class="slider-row"${key === "elevation" ? " data-shadow-ground" : ""}><span>${label}</span><input type="range" aria-label="阴影${label}" data-shadow="${key}" min="${min}" max="${max}"><output></output></label>`,
          )
          .join("")}
        <small></small>
      </div>
    </div>
  </details>`;
  const badge = container.querySelector("[data-shadow-badge]");
  const enabled = container.querySelector('input[type="checkbox"]');
  const panel = container.querySelector(".panel-sub");
  const modeSelect = panel.querySelector("[data-shadow-mode]");
  const groundOnly = [...panel.querySelectorAll("[data-shadow-ground]")];
  const sliders = [...panel.querySelectorAll('input[type="range"]')];
  const hint = panel.querySelector("small");
  let lastSnapshot = "";
  function get() {
    const result = {
      enabled: enabled.checked,
      mode: shadowModes.has(modeSelect.value) ? modeSelect.value : "flat",
    };
    for (const el of sliders) result[el.dataset.shadow] = el.valueAsNumber;
    return result;
  }
  function sync() {
    const isGround = modeSelect.value === "ground";
    panel.hidden = !enabled.checked;
    for (const row of groundOnly) row.hidden = !isGround;
    for (const el of sliders)
      el.nextElementSibling.value =
        el.value + (el.dataset.shadow === "opacity" ? "%" : "");
    hint.textContent = isGround ? modeHints.ground : modeHints.flat;
    if (badge) {
      badge.textContent = !enabled.checked
        ? "未启用"
        : isGround
          ? "立式接地"
          : "平铺软影";
    }
  }
  function set(settings) {
    const data = normalizeShadow(settings);
    enabled.checked = data.enabled;
    modeSelect.value = data.mode;
    for (const el of sliders) el.value = data[el.dataset.shadow];
    sync();
    lastSnapshot = JSON.stringify(get());
  }
  function notify() {
    sync();
    const next = JSON.stringify(get());
    if (next !== lastSnapshot) {
      lastSnapshot = next;
      onChange();
    }
  }
  container.oninput = notify;
  container.onchange = notify;
  set();
  return { get, set };
}

// Analyze the subject's alpha mask to locate the true ground contact line,
// per-column bottom silhouette, and grounded contact footprint (<= 12% height from maxY).
export function analyzeFootprint(rgba, width, height) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const bottomY = new Int32Array(w).fill(-1);
  const contactColumns = new Uint8Array(w);
  if (!rgba || !w || !h || rgba.length < w * h * 4) {
    return {
      empty: true,
      width: w,
      height: h,
      minX: 0,
      maxX: -1,
      minY: h,
      maxY: -1,
      subjectHeight: 0,
      bottomY,
      footLeft: 0,
      footRight: -1,
      footWidth: 0,
      footCenterX: w / 2,
      contactBandTop: 0,
      contactTol: 0,
      contactCount: 0,
      contactColumns,
      contactSpans: [],
    };
  }
  let minX = w,
    maxX = -1,
    minY = h,
    maxY = -1;
  for (let y = 0; y < h; y++) {
    const rowOffset = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (rgba[rowOffset + x * 4 + 3] >= 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        bottomY[x] = y;
      }
    }
  }
  if (maxY < 0) {
    return {
      empty: true,
      width: w,
      height: h,
      minX: 0,
      maxX: -1,
      minY: h,
      maxY: -1,
      subjectHeight: 0,
      bottomY,
      footLeft: 0,
      footRight: -1,
      footWidth: 0,
      footCenterX: w / 2,
      contactBandTop: 0,
      contactTol: 0,
      contactCount: 0,
      contactColumns,
      contactSpans: [],
    };
  }
  const subjectHeight = Math.max(1, maxY - minY + 1);
  const contactTol = Math.max(0, Math.floor(subjectHeight * 0.12));
  const contactBandTop = Math.max(minY, maxY - contactTol);
  let footLeft = w,
    footRight = -1,
    contactCount = 0;
  const contactSpans = [];
  let spanStart = -1,
    spanBottomSum = 0;
  for (let x = 0; x < w; x++) {
    const by = bottomY[x];
    const inContact = by >= 0 && maxY - by <= contactTol;
    if (inContact) {
      contactColumns[x] = 1;
      contactCount++;
      if (x < footLeft) footLeft = x;
      if (x > footRight) footRight = x;
      if (spanStart < 0) {
        spanStart = x;
        spanBottomSum = by;
      } else {
        spanBottomSum += by;
      }
    } else if (spanStart >= 0) {
      const spanEnd = x - 1;
      const spanW = spanEnd - spanStart + 1;
      contactSpans.push({
        left: spanStart,
        right: spanEnd,
        width: spanW,
        centerX: (spanStart + spanEnd) / 2,
        avgBottomY: spanBottomSum / spanW,
      });
      spanStart = -1;
      spanBottomSum = 0;
    }
  }
  if (spanStart >= 0) {
    const spanEnd = w - 1;
    const spanW = spanEnd - spanStart + 1;
    contactSpans.push({
      left: spanStart,
      right: spanEnd,
      width: spanW,
      centerX: (spanStart + spanEnd) / 2,
      avgBottomY: spanBottomSum / spanW,
    });
  }
  const footWidth = footRight >= footLeft ? footRight - footLeft + 1 : 0;
  return {
    empty: false,
    width: w,
    height: h,
    minX,
    maxX,
    minY,
    maxY,
    subjectHeight,
    bottomY,
    footLeft,
    footRight,
    footWidth,
    footCenterX: footWidth ? (footLeft + footRight) / 2 : (minX + maxX) / 2,
    contactBandTop,
    contactTol,
    contactCount,
    contactColumns,
    contactSpans,
  };
}

// Check the uncropped frame. Trimming a rectangular cutout may remove every
// transparent pixel in its crop even when the original mask is valid.
function checkAlpha(t, source) {
  t.drawImage(source, 0, 0, 64, 64);
  const rgba = t.getImageData(0, 0, 64, 64).data;
  let clearBorder = 0,
    visible = false;
  for (let i = 0; i < 4096; i++) {
    const a = rgba[4 * i + 3];
    if (a >= 16) visible = true;
    if (a < 64 && (i < 64 || i >= 4032 || i % 64 === 0 || i % 64 === 63))
      clearBorder++;
  }
  if (!visible) return "未检测到可见主体，已跳过阴影";
  if (clearBorder < 12) return "透明边缘不足，已跳过阴影，请检查抠图";
}

function defaultCreateCanvas() {
  return document.createElement("canvas");
}

// Three-layer studio ground shadow:
// 1) Ambient Ground Glow (broad, ultra-soft floor scatter under footprint)
// 2) Core Ground Shadow (perspective Y-compressed + skewed silhouette with distance falloff)
// 3) Contact AO (tight, sharp occlusion strip derived from the real bottom 14% silhouette)
export function drawGroundShadow(
  ctx,
  mask,
  rect,
  footprint,
  settings,
  createCanvas = defaultCreateCanvas,
) {
  const cfg = normalizeShadow({ ...settings, mode: "ground" });
  if (!cfg.enabled || !cfg.opacity || !footprint || footprint.empty) return;
  const [x, y, w, h] = rect;
  const mw = Math.max(1, footprint.width || mask.width || 1);
  const mh = Math.max(1, footprint.height || mask.height || 1);
  const span = Math.max(w, h);
  const canvasW = ctx.canvas?.width || span;
  const unit = Math.min(canvasW, span) / 1000;

  const op = cfg.opacity / 100;
  const soft = cfg.softness / 100;
  const off = cfg.offset / 100;
  const elev = cfg.elevation / 100;

  const groundY = y + ((footprint.maxY + 1) / mh) * h;
  const subjH = Math.max(1, (footprint.subjectHeight / mh) * h);
  const footLeftX = x + (footprint.footLeft / mw) * w;
  const footRightX = x + ((footprint.footRight + 1) / mw) * w;
  const footSpanW = Math.max(w * 0.12, footRightX - footLeftX);
  const footCenterX = (footLeftX + footRightX) / 2;

  // Prepare offscreen Core Ground Shadow mask with vertical distance falloff
  // (dense near the ground contact line, fading softly away from the subject).
  const coreCanvas = createCanvas();
  coreCanvas.width = mw;
  coreCanvas.height = mh;
  const coreCtx = coreCanvas.getContext("2d");
  coreCtx.drawImage(mask, 0, 0, mw, mh);
  if (typeof coreCtx.createLinearGradient === "function") {
    const falloff = coreCtx.createLinearGradient(
      0,
      footprint.maxY + 1,
      0,
      footprint.minY,
    );
    falloff.addColorStop(0, "rgba(0,0,0,1)");
    falloff.addColorStop(0.28, "rgba(0,0,0,0.68)");
    falloff.addColorStop(0.62, "rgba(0,0,0,0.28)");
    falloff.addColorStop(1, "rgba(0,0,0,0.04)");
    coreCtx.globalCompositeOperation = "destination-in";
    coreCtx.fillStyle = falloff;
    coreCtx.fillRect(0, 0, mw, mh);
  }

  // Prepare offscreen Contact AO mask directly from the real bottom 14% silhouette band,
  // modulated column-by-column by actual ground contact proximity (maxY - bottomY[x])
  // so curved, tilted, or multi-foot bases only cast tight occlusion where they touch ground.
  const bandH = Math.max(1, Math.round(footprint.subjectHeight * 0.14));
  const bandTop = Math.max(0, footprint.maxY + 1 - bandH);
  const bandSrcH = Math.max(1, footprint.maxY + 1 - bandTop);
  const contactCanvas = createCanvas();
  contactCanvas.width = mw;
  contactCanvas.height = bandSrcH;
  const contactCtx = contactCanvas.getContext("2d");
  contactCtx.drawImage(mask, 0, bandTop, mw, bandSrcH, 0, 0, mw, bandSrcH);
  if (typeof contactCtx.createLinearGradient === "function") {
    const aoFade = contactCtx.createLinearGradient(0, bandSrcH, 0, 0);
    aoFade.addColorStop(0, "rgba(0,0,0,1)");
    aoFade.addColorStop(0.7, "rgba(0,0,0,0.75)");
    aoFade.addColorStop(1, "rgba(0,0,0,0.2)");
    contactCtx.globalCompositeOperation = "destination-in";
    contactCtx.fillStyle = aoFade;
    contactCtx.fillRect(0, 0, mw, bandSrcH);
  }
  if (
    footprint.bottomY &&
    typeof contactCtx.getImageData === "function" &&
    typeof contactCtx.putImageData === "function"
  ) {
    const img = contactCtx.getImageData(0, 0, mw, bandSrcH);
    const data = img.data;
    const tol = Math.max(1, footprint.contactTol || 1);
    const invTol2 = 1 / (tol * tol);
    for (let cx = 0; cx < mw; cx++) {
      const by = footprint.bottomY[cx];
      let colFactor = 0;
      if (by >= 0) {
        const gap = Math.max(0, footprint.maxY - by);
        colFactor = Math.exp(-gap * gap * invTol2 * 2.2);
      }
      if (colFactor >= 0.995) continue;
      for (let cy = 0; cy < bandSrcH; cy++) {
        const ai = (cy * mw + cx) * 4 + 3;
        data[ai] = Math.round(data[ai] * colFactor);
      }
    }
    contactCtx.putImageData(img, 0, 0);
  }

  ctx.save();
  try {
    // Layer 3 (bottom): Ambient Ground Glow — broad soft scatter under the grounded footprint.
    const ambRx =
      Math.max(footSpanW * 0.68, w * 0.36) * (1 + soft * 0.18 + elev * 0.12);
    const ambRy = Math.max(
      4 * unit,
      subjH * (0.055 + soft * 0.045 + elev * 0.04),
    );
    const ambCx = footCenterX + off * w * 0.08;
    const ambCy = groundY + subjH * (0.02 + elev * 0.03);
    const ambBlur = Math.max(4, (10 + 18 * soft) * unit);
    const ambAlpha = Math.min(0.38, op * (0.34 + 0.08 * soft));
    ctx.save();
    ctx.filter = "blur(" + ambBlur.toFixed(2) + "px)";
    ctx.globalAlpha = ambAlpha;
    ctx.translate(ambCx, ambCy);
    ctx.scale(1, ambRy / Math.max(1, ambRx));
    if (typeof ctx.createRadialGradient === "function") {
      const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, ambRx);
      grad.addColorStop(0, "rgba(0,0,0,1)");
      grad.addColorStop(0.45, "rgba(0,0,0,0.42)");
      grad.addColorStop(0.78, "rgba(0,0,0,0.12)");
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = "#000";
    }
    ctx.beginPath();
    ctx.arc(0, 0, ambRx, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Layer 2 (middle): Core Ground Shadow — perspective compressed along groundY with light skew
    // and clear floor projection beneath/beside the grounded base.
    const compressY = 0.16 + 0.14 * elev;
    const skewX = off * (0.45 + 0.4 * elev);
    const shiftX = off * w * (0.035 + 0.055 * elev);
    const baseDrop = subjH * (0.05 + 0.08 * elev);
    const coreBlur = Math.max(1.5, (4.5 + 15 * soft + 4 * elev) * unit);
    const coreAlpha = Math.min(0.68, op * 0.62);
    ctx.save();
    ctx.filter = "blur(" + coreBlur.toFixed(2) + "px)";
    ctx.globalAlpha = coreAlpha;
    ctx.translate(footCenterX + shiftX, groundY + baseDrop);
    ctx.transform(1, 0, -skewX, compressY, 0, 0);
    ctx.translate(-footCenterX, -groundY);
    ctx.drawImage(coreCanvas, x, y, w, h);
    ctx.restore();

    // Layer 1 (top): Contact AO — real bottom 14% silhouette squashed to 0.06..0.10 * h.
    const aoRatio = 0.06 + 0.04 * (0.5 * soft + 0.5 * elev);
    const aoH = Math.max(2, subjH * aoRatio);
    const aoY = groundY - aoH * 0.45;
    const aoDx = off * 3 * unit;
    const aoBlur = Math.max(
      1.2,
      Math.min(3.6, (1.2 + 1.8 * soft) * Math.max(1, unit)),
    );
    const aoAlpha = Math.min(0.9, op * 1.05);
    ctx.save();
    ctx.filter = "blur(" + aoBlur.toFixed(2) + "px)";
    ctx.globalAlpha = aoAlpha;
    ctx.drawImage(contactCanvas, x + aoDx, aoY, w, aoH);
    ctx.restore();
  } finally {
    ctx.restore();
    coreCanvas.width = 0;
    contactCanvas.width = 0;
  }
}

// Flat mode: two layers for a flat-lay photo (short contact + soft directional penumbra).
// Ground mode: three-layer studio ground shadow anchored to the subject's real bottom footprint.
export function drawShadow(ctx, source, crop, rect, settings) {
  const cfg = normalizeShadow(settings);
  const { enabled, mode, opacity, softness, offset } = cfg;
  if (!enabled || !opacity) return;
  const mask = document.createElement("canvas");
  mask.width = mask.height = 64;
  const t = mask.getContext("2d", { willReadFrequently: true });
  const warning = checkAlpha(t, source);
  if (warning) {
    mask.width = 0;
    return warning;
  }
  const [x, y, w, h] = rect;
  const span = Math.max(w, h);
  const k = Math.min(1, 1024 / span);
  mask.width = Math.max(1, Math.round(w * k));
  mask.height = Math.max(1, Math.round(h * k));
  t.imageSmoothingQuality = "high";
  if (crop) t.drawImage(source, ...crop, 0, 0, mask.width, mask.height);
  else t.drawImage(source, 0, 0, mask.width, mask.height);
  t.globalCompositeOperation = "source-in";
  t.fillStyle = "#000";
  t.fillRect(0, 0, mask.width, mask.height);
  if (mode === "ground") {
    try {
      const rgba = t.getImageData(0, 0, mask.width, mask.height).data;
      const footprint = analyzeFootprint(rgba, mask.width, mask.height);
      drawGroundShadow(ctx, mask, rect, footprint, cfg);
    } finally {
      mask.width = 0;
    }
    return;
  }
  // Distances relative to output pixels, independent of source resolution.
  const unit = Math.min(ctx.canvas.width, span) / 1000;
  const dx = offset * 0.4 * unit;
  function layer(alpha, radius, left, top) {
    ctx.filter = "blur(" + Math.max(0.5, radius * unit) + "px)";
    ctx.globalAlpha = (alpha * opacity) / 100;
    ctx.drawImage(mask, x + left, y + top, w, h);
  }
  ctx.save();
  try {
    layer(0.55, 3 + 0.24 * softness, dx, 9 * unit);
    layer(0.7, 1 + 0.055 * softness, dx * 0.14, 2.5 * unit);
  } finally {
    ctx.restore();
    mask.width = 0;
  }
}
