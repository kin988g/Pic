const controls = [
  ["opacity", "浓度", 0, 80, 30],
  ["softness", "柔和度", 0, 100, 50],
  ["offset", "左右偏移", -100, 100, 12],
];

export function normalizeShadow(settings) {
  const result = { enabled: settings?.enabled === true };
  for (const [key, , min, max, initial] of controls) {
    const v = settings?.[key];
    result[key] = Number.isFinite(v)
      ? Math.round(Math.max(min, Math.min(max, v)))
      : initial;
  }
  return result;
}

export function setupShadow(container, onChange) {
  container.innerHTML = `<label><input type="checkbox">接触阴影</label>
    <div hidden style="display:grid;gap:10px">
    ${controls.map(([key, label, min, max]) => `<label>${label}<input type="range" aria-label="阴影${label}" data-shadow="${key}" min="${min}" max="${max}"><output style="min-width:3em;text-align:right"></output></label>`).join("")}
    <small>适合平铺的配件。请先抠图或使用透明图片。透明导出也会保留阴影。</small>
    </div>`;
  const enabled = container.querySelector("input");
  const panel = container.querySelector("div");
  const sliders = [...panel.querySelectorAll("input")];
  function sync() {
    panel.hidden = !enabled.checked;
    for (const el of sliders)
      el.nextElementSibling.value =
        el.value + (el.dataset.shadow === "opacity" ? "%" : "");
  }
  function get() {
    const result = { enabled: enabled.checked };
    for (const el of sliders) result[el.dataset.shadow] = el.valueAsNumber;
    return result;
  }
  function set(settings) {
    const data = normalizeShadow(settings);
    enabled.checked = data.enabled;
    for (const el of sliders) el.value = data[el.dataset.shadow];
    sync();
  }
  container.oninput = () => {
    sync();
    onChange();
  };
  set();
  return { get, set };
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

// Two layers for a flat-lay photo: a short, dense contact shadow and a
// softer, directional penumbra. Use the same source crop as the subject.
export function drawShadow(ctx, source, crop, rect, settings) {
  const { enabled, opacity, softness, offset } = normalizeShadow(settings);
  if (!enabled || !opacity) return;
  const mask = document.createElement("canvas");
  mask.width = mask.height = 64;
  const t = mask.getContext("2d", { willReadFrequently: true });
  const warning = checkAlpha(t, source);
  if (warning) return warning;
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
