const OPAQUE_ALPHA = 235;
const LOW_ALPHA = 48;
const BG_SAMPLE_MAX_ALPHA = 24;
const BG_FALLBACK_MAX_ALPHA = 80;
const MIN_UNMIX_ALPHA = 0.18;
const MIN_FG_BG_DIST = 24;

const clamp = (v, min = 0, max = 1) => Math.max(min, Math.min(max, v));

function unit(v) {
  return Number.isFinite(v) ? Math.round(clamp(v, 0, 1) * 100) / 100 || 0 : 0;
}

function colorDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function normalizeDefringe(value) {
  return {
    strength: unit(value?.strength),
    halo: unit(value?.halo),
  };
}

// Precomputed inverse Euclidean distances for 3x3 (inner) and 5x5 (outer ring)
// neighborhoods so edge pixels can sample nearby foreground/background fast.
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

function sampleForeground(src, width, height, x, y, ring) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let wSum = 0;
  for (let k = 0; k < ring.length; k++) {
    const nx = x + ring[k][0];
    const ny = y + ring[k][1];
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const ni = (ny * width + nx) * 4;
    const na = src[ni + 3];
    if (na < OPAQUE_ALPHA) continue;
    const w = (na / 255) * ring[k][2];
    sumR += src[ni] * w;
    sumG += src[ni + 1] * w;
    sumB += src[ni + 2] * w;
    wSum += w;
  }
  if (!wSum) return null;
  return [sumR / wSum, sumG / wSum, sumB / wSum];
}

function sampleLowAlphaBackground(src, width, height, x, y, ring, maxAlpha) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let wSum = 0;
  for (let k = 0; k < ring.length; k++) {
    const nx = x + ring[k][0];
    const ny = y + ring[k][1];
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const ni = (ny * width + nx) * 4;
    const na = src[ni + 3];
    if (na === 0 || na > maxAlpha) continue;
    const w = ((maxAlpha + 1 - na) / (maxAlpha + 1)) * ring[k][2];
    sumR += src[ni] * w;
    sumG += src[ni + 1] * w;
    sumB += src[ni + 2] * w;
    wSum += w;
  }
  if (!wSum) return null;
  return [sumR / wSum, sumG / wSum, sumB / wSum];
}

function estimateBackground(src, width, height, x, y, fg, obs, alphaByte) {
  const direct =
    sampleLowAlphaBackground(
      src,
      width,
      height,
      x,
      y,
      RING_1,
      BG_SAMPLE_MAX_ALPHA,
    ) ||
    sampleLowAlphaBackground(
      src,
      width,
      height,
      x,
      y,
      RING_2,
      BG_SAMPLE_MAX_ALPHA,
    );
  if (direct) return direct;

  const softCap = Math.min(BG_FALLBACK_MAX_ALPHA, Math.floor(alphaByte * 0.6));
  if (softCap > 0) {
    const outer =
      sampleLowAlphaBackground(src, width, height, x, y, RING_1, softCap) ||
      sampleLowAlphaBackground(src, width, height, x, y, RING_2, softCap);
    if (outer) return outer;
  }

  if (!fg) return null;
  const a = alphaByte / 255;
  const denomBg = Math.max(1 - a, 0.15);
  return [
    clamp((obs[0] - a * fg[0]) / denomBg, 0, 255),
    clamp((obs[1] - a * fg[1]) / denomBg, 0, 255),
    clamp((obs[2] - a * fg[2]) / denomBg, 0, 255),
  ];
}

// Physical foreground color unmixing from I = a * F + (1 - a) * B.
// Combines the exact unmixed estimate with the local opaque foreground mean
// weighted by alpha confidence so high-alpha edges keep metallic highlights
// while very low-alpha pixels avoid 1/a noise amplification.
export function unmixPixel(obs, alpha, fg, bg) {
  const r0 = clamp(Number.isFinite(obs?.[0]) ? obs[0] : 0, 0, 255);
  const g0 = clamp(Number.isFinite(obs?.[1]) ? obs[1] : 0, 0, 255);
  const b0 = clamp(Number.isFinite(obs?.[2]) ? obs[2] : 0, 0, 255);
  const a = Number.isFinite(alpha)
    ? clamp(alpha > 1 ? alpha / 255 : alpha, 0, 1)
    : 0;

  const hasFg =
    Array.isArray(fg) &&
    fg.length >= 3 &&
    Number.isFinite(fg[0]) &&
    Number.isFinite(fg[1]) &&
    Number.isFinite(fg[2]);
  const hasBg =
    Array.isArray(bg) &&
    bg.length >= 3 &&
    Number.isFinite(bg[0]) &&
    Number.isFinite(bg[1]) &&
    Number.isFinite(bg[2]);

  if (!hasFg && !hasBg) return [r0, g0, b0];
  if (hasFg && !hasBg) {
    return [
      clamp(fg[0], 0, 255),
      clamp(fg[1], 0, 255),
      clamp(fg[2], 0, 255),
    ];
  }

  const denom = Math.max(a, MIN_UNMIX_ALPHA);
  const inv = 1 - a;
  const ur = clamp((r0 - inv * bg[0]) / denom, 0, 255);
  const ug = clamp((g0 - inv * bg[1]) / denom, 0, 255);
  const ub = clamp((b0 - inv * bg[2]) / denom, 0, 255);

  if (!hasFg) {
    const conf = smoothstep(0.12, 0.5, a);
    return [
      clamp(r0 + (ur - r0) * conf, 0, 255),
      clamp(g0 + (ug - g0) * conf, 0, 255),
      clamp(b0 + (ub - b0) * conf, 0, 255),
    ];
  }

  const dFB = colorDist(fg, bg);
  if (dFB < MIN_FG_BG_DIST) {
    const keepObs = smoothstep(0.2, 0.85, a);
    return [
      clamp(fg[0] + (r0 - fg[0]) * keepObs, 0, 255),
      clamp(fg[1] + (g0 - fg[1]) * keepObs, 0, 255),
      clamp(fg[2] + (b0 - fg[2]) * keepObs, 0, 255),
    ];
  }

  const dUB = colorDist([ur, ug, ub], bg);
  const sepByAbs = clamp((dUB - 18) / 22, 0, 1);
  const sepByRel = clamp((dUB / dFB - 0.06) / 0.1, 0, 1);
  const sepGate = Math.min(sepByAbs, sepByRel);

  const alphaConf = smoothstep(0.12, 0.72, a);
  const w = alphaConf * sepGate;

  return [
    clamp(fg[0] + (ur - fg[0]) * w, 0, 255),
    clamp(fg[1] + (ug - fg[1]) * w, 0, 255),
    clamp(fg[2] + (ub - fg[2]) * w, 0, 255),
  ];
}

// Dual-estimation physical foreground unmixing for semi-transparent cutout edges.
// Reads from an immutable snapshot so low-alpha background samples are never
// biased by scan order, while leaving alpha >= 235 and alpha === 0 untouched.
export function unmixForeground(rgba, width, height, strength) {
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
  const src = new Uint8ClampedArray(rgba);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (row + x) * 4;
      const a = src[idx + 3];
      if (a === 0 || a >= OPAQUE_ALPHA) continue;

      const obs = [src[idx], src[idx + 1], src[idx + 2]];
      const fg =
        sampleForeground(src, width, height, x, y, RING_1) ||
        sampleForeground(src, width, height, x, y, RING_2);
      const bg = estimateBackground(src, width, height, x, y, fg, obs, a);

      if (fg || bg) {
        const target = unmixPixel(obs, a / 255, fg, bg);
        const blend = Math.min(1, s * (0.75 + 0.5 * (1 - a / OPAQUE_ALPHA)));
        rgba[idx] = Math.round(obs[0] + (target[0] - obs[0]) * blend);
        rgba[idx + 1] = Math.round(obs[1] + (target[1] - obs[1]) * blend);
        rgba[idx + 2] = Math.round(obs[2] + (target[2] - obs[2]) * blend);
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

// Purify color-contaminated semi-transparent cutout edges without touching
// interior opaque pixels (alpha >= 235) or fully transparent pixels (alpha === 0).
export function applyDefringe(rgba, width, height, strength) {
  return unmixForeground(rgba, width, height, strength);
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
