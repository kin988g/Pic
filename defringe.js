const OPAQUE_ALPHA = 235;
const LOW_ALPHA = 48;

const clamp = (v, min = 0, max = 1) => Math.max(min, Math.min(max, v));

function unit(v) {
  return Number.isFinite(v) ? Math.round(clamp(v, 0, 1) * 100) / 100 || 0 : 0;
}

export function normalizeDefringe(value) {
  return {
    strength: unit(value?.strength),
    halo: unit(value?.halo),
  };
}

// Precomputed inverse Euclidean distances for 3x3 (inner) and 5x5 (outer ring)
// neighborhoods so edge pixels can sample nearby opaque foreground pixels fast.
const RING_1 = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, Math.SQRT1_2],
  [1, -1, Math.SQRT1_2],
  [-1, 1, Math.SQRT1_2],
  [1, 1, Math.SQRT1_2],
];

const RING_2 = [];
for (let dy = -2; dy <= 2; dy++) {
  for (let dx = -2; dx <= 2; dx++) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) === 2) {
      RING_2.push([dx, dy, 1 / Math.hypot(dx, dy)]);
    }
  }
}

function sampleForeground(rgba, width, height, x, y, ring) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let wSum = 0;
  for (let k = 0; k < ring.length; k++) {
    const nx = x + ring[k][0];
    const ny = y + ring[k][1];
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const ni = (ny * width + nx) * 4;
    const na = rgba[ni + 3];
    if (na < OPAQUE_ALPHA) continue;
    const w = (na / 255) * ring[k][2];
    sumR += rgba[ni] * w;
    sumG += rgba[ni + 1] * w;
    sumB += rgba[ni + 2] * w;
    wSum += w;
  }
  if (!wSum) return null;
  return [sumR / wSum, sumG / wSum, sumB / wSum];
}

// Purify color-contaminated semi-transparent cutout edges without touching
// interior opaque pixels (alpha >= 235) or fully transparent pixels (alpha === 0).
// Because opaque source pixels are never mutated, reading in-place has no order bias.
export function applyDefringe(rgba, width, height, strength) {
  if (
    !rgba ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(strength) ||
    strength <= 0
  ) {
    return rgba;
  }
  const s = clamp(strength, 0, 1);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (row + x) * 4;
      const a = rgba[idx + 3];
      if (a === 0 || a >= OPAQUE_ALPHA) continue;

      const target =
        sampleForeground(rgba, width, height, x, y, RING_1) ||
        sampleForeground(rgba, width, height, x, y, RING_2);

      if (target) {
        const blend = Math.min(1, s * (0.75 + 0.5 * (1 - a / OPAQUE_ALPHA)));
        rgba[idx] = Math.round(rgba[idx] + (target[0] - rgba[idx]) * blend);
        rgba[idx + 1] = Math.round(
          rgba[idx + 1] + (target[1] - rgba[idx + 1]) * blend,
        );
        rgba[idx + 2] = Math.round(
          rgba[idx + 2] + (target[2] - rgba[idx + 2]) * blend,
        );
        if (a < LOW_ALPHA) {
          rgba[idx + 3] = Math.round(a * (1 - s * 0.55 * (1 - a / LOW_ALPHA)));
        }
      } else if (a < LOW_ALPHA) {
        rgba[idx + 3] = Math.round(a * (1 - s * 0.65 * (1 - a / LOW_ALPHA)));
      }
    }
  }
  return rgba;
}

export function drawBacklight(ctx, rect, halo) {
  if (
    !ctx ||
    !rect ||
    !Number.isFinite(halo) ||
    halo <= 0 ||
    typeof ctx.createRadialGradient !== "function"
  ) {
    return;
  }
  const [x, y, w, h] = rect;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    return;
  }
  const k = clamp(halo, 0, 1);
  const cx = x + w / 2;
  const cy = y + h / 2;
  const radius = Math.max(w, h) * 0.78;
  const peak = Number((0.22 * k).toFixed(4));
  const mid = Number((0.1 * k).toFixed(4));
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  grad.addColorStop(0, `rgba(215, 224, 240, ${peak})`);
  grad.addColorStop(0.55, `rgba(215, 224, 240, ${mid})`);
  grad.addColorStop(1, "rgba(215, 224, 240, 0)");

  if (typeof ctx.save === "function") ctx.save();
  try {
    ctx.fillStyle = grad;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
  } finally {
    if (typeof ctx.restore === "function") ctx.restore();
  }
}

export function setupDefringe(container, refresh) {
  container.innerHTML = `<strong>边缘净化与背光</strong>
    <label>去白边强度<input type="range" aria-label="去白边强度" data-defringe="strength" min="0" max="100" step="1" value="0"><output style="min-width:3em;text-align:right;font-variant-numeric:tabular-nums"></output></label>
    <label>深底背光分离<input type="range" aria-label="深底背光分离" data-defringe="halo" min="0" max="100" step="1" value="0"><output style="min-width:3em;text-align:right;font-variant-numeric:tabular-nums"></output></label>
    <small>净化浅底抠图残留的边缘白边，并在深色背景上为暗色主体补一层柔和背光。</small>`;
  const sliders = [...container.querySelectorAll("[data-defringe]")];
  function sync() {
    for (const el of sliders) {
      el.nextElementSibling.value = el.value + "%";
    }
  }
  function get() {
    const raw = {};
    for (const el of sliders) raw[el.dataset.defringe] = el.valueAsNumber / 100;
    return normalizeDefringe(raw);
  }
  function set(value) {
    const data = normalizeDefringe(value);
    for (const el of sliders) {
      el.value = String(Math.round(data[el.dataset.defringe] * 100));
    }
    sync();
  }
  container.oninput = () => {
    sync();
    refresh();
  };
  set();
  return { get, set };
}
