const OPAQUE_ALPHA = 235;
const LOW_ALPHA = 48;
const BG_SAMPLE_MAX_ALPHA = 24;
const BG_FALLBACK_MAX_ALPHA = 80;
const MIN_UNMIX_ALPHA = 0.18;
const MIN_FG_BG_DIST = 24;
const FG_PROP_PASSES = 8;
const BG_PROP_PASSES = 6;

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

// 8-neighborhood offsets with inverse Euclidean distance weights.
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

// Multi-pass outward color propagation across semi-transparent pixels so wide
// 3-8px soft cutout fringes always receive an accurate nearest foreground color.
// Seeds from strictly interior opaque pixels first so 1px neural-matte dilation
// onto white backdrops cannot contaminate propagated dark-metal foreground color.
function buildPropagatedForeground(src, width, height) {
  const n = width * height;
  const fgRgb = new Float32Array(n * 3);
  const hasFg = new Uint8Array(n);
  const boundaryOpaque = [];
  const pending = [];

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      const a = src[i * 4 + 3];
      if (a >= OPAQUE_ALPHA) {
        const isInterior =
          (x === 0 || src[(i - 1) * 4 + 3] >= OPAQUE_ALPHA) &&
          (x === width - 1 || src[(i + 1) * 4 + 3] >= OPAQUE_ALPHA) &&
          (y === 0 || src[(i - width) * 4 + 3] >= OPAQUE_ALPHA) &&
          (y === height - 1 || src[(i + width) * 4 + 3] >= OPAQUE_ALPHA);
        if (isInterior) {
          hasFg[i] = 1;
          fgRgb[i * 3] = src[i * 4];
          fgRgb[i * 3 + 1] = src[i * 4 + 1];
          fgRgb[i * 3 + 2] = src[i * 4 + 2];
        } else {
          boundaryOpaque.push(i);
        }
      } else if (a > 0) {
        pending.push(i);
      }
    }
  }

  // Pull clean interior color 1px out to boundary opaque pixels; fall back to own
  // RGB for thin 1-2px features that have no strictly interior opaque neighbor.
  if (boundaryOpaque.length) {
    const filled = [];
    const fallback = [];
    for (let k = 0; k < boundaryOpaque.length; k++) {
      const idx = boundaryOpaque[k];
      const x = idx % width;
      const y = (idx - x) / width;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let wSum = 0;
      for (let m = 0; m < 8; m++) {
        const nx = x + RING_1[m][0];
        const ny = y + RING_1[m][1];
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (!hasFg[nIdx]) continue;
        const w = RING_1[m][2];
        sumR += fgRgb[nIdx * 3] * w;
        sumG += fgRgb[nIdx * 3 + 1] * w;
        sumB += fgRgb[nIdx * 3 + 2] * w;
        wSum += w;
      }
      if (wSum > 0) {
        filled.push(idx, sumR / wSum, sumG / wSum, sumB / wSum);
      } else {
        fallback.push(idx);
      }
    }
    for (let k = 0; k < filled.length; k += 4) {
      const idx = filled[k];
      hasFg[idx] = 1;
      fgRgb[idx * 3] = filled[k + 1];
      fgRgb[idx * 3 + 1] = filled[k + 2];
      fgRgb[idx * 3 + 2] = filled[k + 3];
    }
    for (let k = 0; k < fallback.length; k++) {
      const idx = fallback[k];
      hasFg[idx] = 1;
      fgRgb[idx * 3] = src[idx * 4];
      fgRgb[idx * 3 + 1] = src[idx * 4 + 1];
      fgRgb[idx * 3 + 2] = src[idx * 4 + 2];
    }
  }

  let frontier = pending;
  for (let pass = 0; pass < FG_PROP_PASSES && frontier.length; pass++) {
    const filled = [];
    const nextFrontier = [];
    for (let k = 0; k < frontier.length; k++) {
      const idx = frontier[k];
      const x = idx % width;
      const y = (idx - x) / width;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let wSum = 0;
      for (let m = 0; m < 8; m++) {
        const nx = x + RING_1[m][0];
        const ny = y + RING_1[m][1];
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (!hasFg[nIdx]) continue;
        const na = src[nIdx * 4 + 3];
        const w = (na >= OPAQUE_ALPHA ? na / 255 : 0.75) * RING_1[m][2];
        sumR += fgRgb[nIdx * 3] * w;
        sumG += fgRgb[nIdx * 3 + 1] * w;
        sumB += fgRgb[nIdx * 3 + 2] * w;
        wSum += w;
      }
      if (wSum > 0) {
        filled.push(idx, sumR / wSum, sumG / wSum, sumB / wSum);
      } else {
        nextFrontier.push(idx);
      }
    }
    if (!filled.length) break;
    for (let k = 0; k < filled.length; k += 4) {
      const idx = filled[k];
      hasFg[idx] = 1;
      fgRgb[idx * 3] = filled[k + 1];
      fgRgb[idx * 3 + 1] = filled[k + 2];
      fgRgb[idx * 3 + 2] = filled[k + 3];
    }
    frontier = nextFrontier;
  }

  return { fgRgb, hasFg };
}

// Propagate reliable low-alpha background samples inward across semi-transparent
// edges, un-biasing each seed with the propagated foreground color (B = (I - aF)/(1-a))
// so even 4-5px wide soft fringes unmix against the true backdrop color.
function buildPropagatedBackground(src, width, height, fgRgb, hasFg) {
  const n = width * height;
  const bgRgb = new Float32Array(n * 3);
  const hasBg = new Uint8Array(n);
  const pending = [];

  for (let i = 0; i < n; i++) {
    const a = src[i * 4 + 3];
    if (a > 0 && a <= BG_SAMPLE_MAX_ALPHA) {
      hasBg[i] = 1;
      const o = i * 4;
      if (hasFg[i]) {
        const af = a / 255;
        const inv = 1 - af;
        const fi = i * 3;
        bgRgb[fi] = clamp((src[o] - af * fgRgb[fi]) / inv, 0, 255);
        bgRgb[fi + 1] = clamp((src[o + 1] - af * fgRgb[fi + 1]) / inv, 0, 255);
        bgRgb[fi + 2] = clamp((src[o + 2] - af * fgRgb[fi + 2]) / inv, 0, 255);
      } else {
        bgRgb[i * 3] = src[o];
        bgRgb[i * 3 + 1] = src[o + 1];
        bgRgb[i * 3 + 2] = src[o + 2];
      }
    } else if (a > BG_SAMPLE_MAX_ALPHA && a < OPAQUE_ALPHA) {
      pending.push(i);
    }
  }

  let frontier = pending;
  for (let pass = 0; pass < BG_PROP_PASSES && frontier.length; pass++) {
    const filled = [];
    const nextFrontier = [];
    for (let k = 0; k < frontier.length; k++) {
      const idx = frontier[k];
      const x = idx % width;
      const y = (idx - x) / width;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let wSum = 0;
      for (let m = 0; m < 8; m++) {
        const nx = x + RING_1[m][0];
        const ny = y + RING_1[m][1];
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (!hasBg[nIdx]) continue;
        const na = src[nIdx * 4 + 3];
        const w =
          (na <= BG_SAMPLE_MAX_ALPHA
            ? (BG_SAMPLE_MAX_ALPHA + 1 - na) / (BG_SAMPLE_MAX_ALPHA + 1)
            : 0.7) * RING_1[m][2];
        sumR += bgRgb[nIdx * 3] * w;
        sumG += bgRgb[nIdx * 3 + 1] * w;
        sumB += bgRgb[nIdx * 3 + 2] * w;
        wSum += w;
      }
      if (wSum > 0) {
        filled.push(idx, sumR / wSum, sumG / wSum, sumB / wSum);
      } else {
        nextFrontier.push(idx);
      }
    }
    if (!filled.length) break;
    for (let k = 0; k < filled.length; k += 4) {
      const idx = filled[k];
      hasBg[idx] = 1;
      bgRgb[idx * 3] = filled[k + 1];
      bgRgb[idx * 3 + 1] = filled[k + 2];
      bgRgb[idx * 3 + 2] = filled[k + 3];
    }
    frontier = nextFrontier;
  }

  return { bgRgb, hasBg };
}

function sampleOuterSoftBg(src, width, height, x, y, maxAlpha) {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let wSum = 0;
  for (let m = 0; m < 8; m++) {
    const nx = x + RING_1[m][0];
    const ny = y + RING_1[m][1];
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    const ni = (ny * width + nx) * 4;
    const na = src[ni + 3];
    if (na === 0 || na > maxAlpha) continue;
    const w = ((maxAlpha + 1 - na) / (maxAlpha + 1)) * RING_1[m][2];
    sumR += src[ni] * w;
    sumG += src[ni + 1] * w;
    sumB += src[ni + 2] * w;
    wSum += w;
  }
  if (!wSum) return null;
  return [sumR / wSum, sumG / wSum, sumB / wSum];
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
  const dOB = colorDist([r0, g0, b0], bg);
  const sepByAbs = clamp((dUB - 22) / 24, 0, 1);
  const sepByRel = clamp((dUB / dFB - 0.12) / 0.08, 0, 1);
  const obsSep = clamp((dOB / dFB - 0.08) / 0.06, 0, 1);
  const sepGate = Math.min(sepByAbs, sepByRel, obsSep);

  const alphaConf = smoothstep(0.12, 0.72, a);
  const w = alphaConf * sepGate;

  return [
    clamp(fg[0] + (ur - fg[0]) * w, 0, 255),
    clamp(fg[1] + (ug - fg[1]) * w, 0, 255),
    clamp(fg[2] + (ub - fg[2]) * w, 0, 255),
  ];
}

// Multi-scale foreground propagation + physical foreground unmixing for cutout edges.
// Reads from an immutable snapshot so wide 3-5px soft halos are cleanly purified
// without scan-order bias, while leaving alpha >= 235 and alpha === 0 untouched.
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
  const { fgRgb, hasFg } = buildPropagatedForeground(src, width, height);
  const { bgRgb, hasBg } = buildPropagatedBackground(
    src,
    width,
    height,
    fgRgb,
    hasFg,
  );

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const pIdx = row + x;
      const idx = pIdx * 4;
      const a = src[idx + 3];
      if (a === 0 || a >= OPAQUE_ALPHA) continue;

      const obs = [src[idx], src[idx + 1], src[idx + 2]];
      const fg = hasFg[pIdx]
        ? [fgRgb[pIdx * 3], fgRgb[pIdx * 3 + 1], fgRgb[pIdx * 3 + 2]]
        : null;

      let bg = null;
      if (hasBg[pIdx]) {
        bg = [bgRgb[pIdx * 3], bgRgb[pIdx * 3 + 1], bgRgb[pIdx * 3 + 2]];
      } else {
        const softCap = Math.min(BG_FALLBACK_MAX_ALPHA, Math.floor(a * 0.6));
        if (softCap > 0) {
          bg = sampleOuterSoftBg(src, width, height, x, y, softCap);
        }
        if (!bg && fg) {
          const af = a / 255;
          const denomBg = Math.max(1 - af, 0.15);
          bg = [
            clamp((obs[0] - af * fg[0]) / denomBg, 0, 255),
            clamp((obs[1] - af * fg[1]) / denomBg, 0, 255),
            clamp((obs[2] - af * fg[2]) / denomBg, 0, 255),
          ];
        }
      }

      if (!fg && a < 64) {
        // Isolated semi-transparent matte dust (>8px from any opaque foreground)
        const effS = Math.pow(s, 0.8);
        rgba[idx + 3] =
          effS >= 0.3
            ? 0
            : Math.round(a * (1 - effS * 0.68 * (1 - a / 64)));
      } else if (fg || bg) {
        const target = unmixPixel(obs, a / 255, fg, bg);
        // Perceptually calibrated edge-confidence response so mid/low-alpha
        // white-backdrop fringes clear cleanly on dark backdrops without halos.
        const effS = Math.pow(s, 0.8);
        const edgeBoost = 1 - a / OPAQUE_ALPHA;
        const blend = Math.min(1, effS * (1.04 + 0.36 * edgeBoost));
        rgba[idx] = Math.round(obs[0] + (target[0] - obs[0]) * blend);
        rgba[idx + 1] = Math.round(obs[1] + (target[1] - obs[1]) * blend);
        rgba[idx + 2] = Math.round(obs[2] + (target[2] - obs[2]) * blend);
        if (a < LOW_ALPHA) {
          const hazeFloor = Math.round(16 * effS);
          rgba[idx + 3] =
            a <= hazeFloor
              ? 0
              : Math.round(a * (1 - effS * 0.62 * (1 - a / LOW_ALPHA)));
        }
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
  container.innerHTML = `<details class="panel-group">
    <summary>边缘净化与背光 <small data-defringe-badge>未启用</small></summary>
    <div class="panel-body">
      <label class="slider-row"><span>去白边</span><input type="range" aria-label="去白边强度" data-defringe="strength" min="0" max="100" step="1" value="0"><output></output></label>
      <label class="slider-row"><span>深底背光</span><input type="range" aria-label="深底背光分离" data-defringe="halo" min="0" max="100" step="1" value="0"><output></output></label>
    </div>
  </details>`;
  const badge = container.querySelector("[data-defringe-badge]");
  const sliders = [...container.querySelectorAll("[data-defringe]")];
  function sync() {
    const vals = {};
    for (const el of sliders) {
      el.nextElementSibling.value = el.value + "%";
      vals[el.dataset.defringe] = el.valueAsNumber;
    }
    if (badge) {
      if (!vals.strength && !vals.halo) badge.textContent = "未启用";
      else {
        const parts = [];
        if (vals.strength) parts.push(`去边 ${vals.strength}%`);
        if (vals.halo) parts.push(`背光 ${vals.halo}%`);
        badge.textContent = parts.join(" · ");
      }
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
