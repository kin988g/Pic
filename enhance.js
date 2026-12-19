// Each control is saved as a number, never a DOM string. Old presets are neutral.
const controls = [
  ["exposure", "曝光", -2, 2, 0.05],
  ["temperature", "色温", -100, 100, 1],
  ["tint", "色调", -100, 100, 1],
  ["contrast", "对比度", -100, 100, 1],
  ["shadows", "暗部", -100, 100, 1],
  ["clarity", "清晰度", 0, 100, 1],
  ["sharpen", "锐化", 0, 100, 1],
];
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const SHARPEN_THRESHOLD = 6 / 255;

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function normalizeEnhance(value) {
  const result = { auto: value?.auto === true };
  if (neutral(value?.reference)) {
    result.reference = value.reference.slice();
    // Per-image auto fill would undo the common exposure target.
    result.auto = false;
  }
  for (const [key, , min, max, step] of controls) {
    const v = value?.[key];
    result[key] = Number.isFinite(v)
      ? Math.round(clamp(v, min, max) * (1 / step)) / (1 / step) || 0
      : 0;
  }
  return result;
}

export function activeEnhance(settings) {
  return Object.values(normalizeEnhance(settings)).some(Boolean);
}

// Estimate only a small positive correction from the visible upper midtones.
// A brightly colored toy is a poor gray card, so auto never infers white balance.
function fillLight(data, width, height) {
  const histogram = new Uint32Array(256);
  const stride = Math.max(1, Math.floor(Math.sqrt((width * height) / 65536)));
  let samples = 0;
  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 128) continue;
      const peak = Math.max(data[i], data[i + 1], data[i + 2]);
      histogram[peak]++;
      samples++;
    }
  }
  if (!samples) return 0;
  let target = samples * 0.85;
  for (let i = 0; i < 256; i++) {
    target -= histogram[i];
    if (target <= 0) return clamp((170 - i) / 180, 0, 0.35);
  }
  return 0;
}

function linear(x) {
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

function srgb(x) {
  return x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055;
}

// A lookup table keeps the expensive sRGB operations independent of photo size.
// A smooth shoulder allows extra exposure without hard clipping bright details.
function toneCurve(settings, gain) {
  const table = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    let v = linear(i / 255) * gain;
    if (gain > 1 && v > 0.65) {
      const t = (v - 0.65) / (gain - 0.65);
      v = 0.65 + (v - 0.65) / (1 + (t * (gain - 1)) / 0.35);
    }
    v = srgb(v);
    v += (settings.shadows / 100) * 0.92 * v * (1 - v) ** 3;
    v += (settings.contrast / 100) * 0.85 * v * (1 - v) * (2 * v - 1);
    table[i] = v * 255;
  }
  return table;
}

function neutral(rgb) {
  return (
    Array.isArray(rgb) &&
    rgb.length === 3 &&
    [0, 1, 2].every(
      (i) => Number.isInteger(rgb[i]) && rgb[i] >= 96 && rgb[i] <= 246,
    ) &&
    Math.max(...rgb) - Math.min(...rgb) <= 24
  );
}

// A neutral border is evidence of studio lighting only when the same
// unclipped backdrop is visible along every side. Ignore product colors.
export function neutralBorder(data, n) {
  const sides = [[], [], [], []];
  const band = Math.floor(n / 12);
  if (!band || data.length !== n * n * 4) return;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < band; i++) {
      const top = i * n,
        bottom = (n - i - 1) * n;
      const positions = [top + j, bottom + j, j * n + i, j * n + n - i - 1];
      positions.forEach((index, side) => {
        const offset = 4 * index;
        if (data[offset + 3] !== 255) return;
        const color = [data[offset], data[offset + 1], data[offset + 2]];
        if (neutral(color)) sides[side].push(color);
      });
    }
  const all = sides.flat();
  if (!all.length) return;
  const target = [0, 1, 2].map(
    (c) =>
      all.map((a) => a[c]).sort((a, b) => a - b)[Math.floor(all.length / 2)],
  );
  if (
    neutral(target) &&
    sides.every(
      (side) =>
        side.filter((pixel) =>
          pixel.every((v, c) => Math.abs(v - target[c]) <= 10),
        ).length >=
        n * band * 0.85,
    )
  )
    return target;
}

function measure(image) {
  if (
    !image ||
    Math.min(
      image.naturalWidth || image.width,
      image.naturalHeight || image.height,
    ) < 64
  )
    return;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0, 64, 64);
  return neutralBorder(ctx.getImageData(0, 0, 64, 64).data, 64);
}

export function referenceEV(target, source) {
  if (!neutral(source) || !neutral(target)) return;
  const ev = target.map((v, c) =>
    Math.log2(linear(v / 255) / linear(source[c] / 255)),
  );
  if (
    ev.some((x) => Math.abs(x) > 0.65) ||
    Math.max(...ev) - Math.min(...ev) > 0.32
  )
    return;
  return ev;
}

function boxPassH(inL, inA, outL, outA, width, height, radius) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sumL = 0;
    let sumA = 0;
    let count = 0;
    const initEnd = Math.min(radius, width - 1);
    for (let k = 0; k <= initEnd; k++) {
      sumL += inL[row + k];
      sumA += inA[row + k];
      count++;
    }
    for (let x = 0; x < width; x++) {
      const inv = 1 / count;
      outL[row + x] = sumL * inv;
      outA[row + x] = sumA * inv;
      const add = x + 1 + radius;
      if (add < width) {
        sumL += inL[row + add];
        sumA += inA[row + add];
        count++;
      }
      const rem = x - radius;
      if (rem >= 0) {
        sumL -= inL[row + rem];
        sumA -= inA[row + rem];
        count--;
      }
    }
  }
}

function boxPassV(inL, inA, outL, outA, width, height, radius) {
  const colL = new Float64Array(width);
  const colA = new Float64Array(width);
  const initEnd = Math.min(radius, height - 1);
  let count = 0;
  for (let k = 0; k <= initEnd; k++) {
    const row = k * width;
    for (let x = 0; x < width; x++) {
      colL[x] += inL[row + x];
      colA[x] += inA[row + x];
    }
    count++;
  }
  for (let y = 0; y < height; y++) {
    const inv = 1 / count;
    const outRow = y * width;
    for (let x = 0; x < width; x++) {
      outL[outRow + x] = colL[x] * inv;
      outA[outRow + x] = colA[x] * inv;
    }
    const add = y + 1 + radius;
    if (add < height) {
      const addRow = add * width;
      for (let x = 0; x < width; x++) {
        colL[x] += inL[addRow + x];
        colA[x] += inA[addRow + x];
      }
      count++;
    }
    const rem = y - radius;
    if (rem >= 0) {
      const remRow = rem * width;
      for (let x = 0; x < width; x++) {
        colL[x] -= inL[remRow + x];
        colA[x] -= inA[remRow + x];
      }
      count--;
    }
  }
}

function gauss3PassH(inL, inA, outL, outA, width, height) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      let sumL = inL[idx] * 2;
      let sumA = inA[idx] * 2;
      let w = 2;
      if (x > 0) {
        sumL += inL[idx - 1];
        sumA += inA[idx - 1];
        w += 1;
      }
      if (x + 1 < width) {
        sumL += inL[idx + 1];
        sumA += inA[idx + 1];
        w += 1;
      }
      const inv = 1 / w;
      outL[idx] = sumL * inv;
      outA[idx] = sumA * inv;
    }
  }
}

function gauss3PassV(inL, inA, outL, outA, width, height) {
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const hasPrev = y > 0;
    const hasNext = y + 1 < height;
    const prevRow = row - width;
    const nextRow = row + width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      let sumL = inL[idx] * 2;
      let sumA = inA[idx] * 2;
      let w = 2;
      if (hasPrev) {
        sumL += inL[prevRow + x];
        sumA += inA[prevRow + x];
        w += 1;
      }
      if (hasNext) {
        sumL += inL[nextRow + x];
        sumA += inA[nextRow + x];
        w += 1;
      }
      const inv = 1 / w;
      outL[idx] = sumL * inv;
      outA[idx] = sumA * inv;
    }
  }
}

// Local midtone micro-contrast (clarity) and thresholded edge-aware unsharp mask (sharpen).
// All blur passes use alpha-weighted normalized convolution so transparent background
// pixels can never bleed halos into subject edges, and the alpha channel is never mutated.
export function applyClarityAndSharpen(
  rgba,
  width,
  height,
  clarity = 0,
  sharpen = 0,
) {
  const c = Number.isFinite(clarity) ? clamp(clarity, 0, 100) : 0;
  const s = Number.isFinite(sharpen) ? clamp(sharpen, 0, 100) : 0;
  if (!rgba || width <= 0 || height <= 0 || (c <= 0 && s <= 0)) return rgba;

  const n = width * height;
  if (rgba.length < n * 4) return rgba;

  const luma = new Float32Array(n);
  const alpha = new Float32Array(n);
  const bufL1 = new Float32Array(n);
  const bufA1 = new Float32Array(n);
  const bufL2 = new Float32Array(n);
  const bufA2 = new Float32Array(n);
  const delta = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const a = rgba[p + 3] / 255;
    alpha[i] = a;
    if (a > 0) {
      const l =
        (LUMA_R * rgba[p] + LUMA_G * rgba[p + 1] + LUMA_B * rgba[p + 2]) / 255;
      luma[i] = l;
      bufL1[i] = l * a;
      bufA1[i] = a;
    }
  }

  if (c > 0) {
    const radius = Math.max(2, Math.round(Math.min(width, height) / 160));
    boxPassH(bufL1, bufA1, bufL2, bufA2, width, height, radius);
    boxPassV(bufL2, bufA2, bufL1, bufA1, width, height, radius);
    boxPassH(bufL1, bufA1, bufL2, bufA2, width, height, radius);
    boxPassV(bufL2, bufA2, bufL1, bufA1, width, height, radius);

    const amount = (c / 100) * 0.78;
    const knee = 0.14;
    for (let i = 0; i < n; i++) {
      const a = alpha[i];
      if (a <= 0) continue;
      const wA = bufA1[i];
      if (wA <= 1e-6) continue;
      const l = luma[i];
      const lBlur = bufL1[i] / wA;
      const rawDetail = l - lBlur;
      // Soft knee compresses high-contrast step boundaries to prevent dark/bright HDR halos
      // while preserving full micro-contrast punch on fine matte/metallic textures.
      const softDetail = rawDetail / (1 + Math.abs(rawDetail) / knee);
      const midtoneWeight = 4 * l * (1 - l);
      delta[i] += amount * softDetail * midtoneWeight;
    }
  }

  if (s > 0) {
    if (c > 0) {
      for (let i = 0; i < n; i++) {
        const a = alpha[i];
        bufL1[i] = luma[i] * a;
        bufA1[i] = a;
      }
    }
    gauss3PassH(bufL1, bufA1, bufL2, bufA2, width, height);
    gauss3PassV(bufL2, bufA2, bufL1, bufA1, width, height);

    const amount = (s / 100) * 1.35;
    const overshootMargin = 0.035;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < height ? y + 1 : height - 1;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const a = alpha[i];
        if (a <= 0) continue;
        const wA = bufA1[i];
        if (wA <= 1e-6) continue;
        const l = luma[i];
        const lBlur = bufL1[i] / wA;
        const detail = l - lBlur;
        const absDetail = Math.abs(detail);
        if (absDetail <= SHARPEN_THRESHOLD) continue;
        const gate = smoothstep(
          SHARPEN_THRESHOLD,
          SHARPEN_THRESHOLD * 2,
          absDetail,
        );

        // Compute 3x3 visible local luminance extrema for anti-ringing clamping.
        let lMin = l;
        let lMax = l;
        const x0 = x > 0 ? x - 1 : 0;
        const x1 = x + 1 < width ? x + 1 : width - 1;
        for (let ny = y0; ny <= y1; ny++) {
          const nRow = ny * width;
          for (let nx = x0; nx <= x1; nx++) {
            const ni = nRow + nx;
            if (alpha[ni] < 0.25) continue;
            const nl = luma[ni];
            if (nl < lMin) lMin = nl;
            if (nl > lMax) lMax = nl;
          }
        }
        const sharpTarget = clamp(
          l + clamp(amount * detail * gate, -0.3, 0.3),
          Math.max(0, lMin - overshootMargin),
          Math.min(1, lMax + overshootMargin),
        );
        delta[i] += sharpTarget - l;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const a = alpha[i];
    if (a <= 0) continue;
    const d = delta[i];
    if (d === 0) continue;
    const edgeWeight = a >= 235 / 255 ? 1 : a * a;
    const l = luma[i];
    const lNext = clamp(l + d * edgeWeight, 0, 1);
    const p = i * 4;
    if (l > 1e-4) {
      const r0 = rgba[p];
      const g0 = rgba[p + 1];
      const b0 = rgba[p + 2];
      const ratio = lNext / l;
      const peak = Math.max(r0, g0, b0);
      if (ratio > 1 && peak > 0 && peak * ratio > 255) {
        // Hue-preserving highlight lift: scale proportionally up to the channel ceiling,
        // then apply only a gentle damped neutral lift so bright saturated reds/oranges
        // never shift pink or yellow at sharp boundaries.
        const safeRatio = 255 / peak;
        const rSafe = r0 * safeRatio;
        const gSafe = g0 * safeRatio;
        const bSafe = b0 * safeRatio;
        const lSafe =
          (LUMA_R * rSafe + LUMA_G * gSafe + LUMA_B * bSafe) / 255;
        const extra = clamp((lNext - lSafe) * 0.25, 0, 0.08);
        rgba[p] = clamp(Math.round(rSafe + (255 - rSafe) * extra), 0, 255);
        rgba[p + 1] = clamp(Math.round(gSafe + (255 - gSafe) * extra), 0, 255);
        rgba[p + 2] = clamp(Math.round(bSafe + (255 - bSafe) * extra), 0, 255);
      } else {
        rgba[p] = clamp(Math.round(r0 * ratio), 0, 255);
        rgba[p + 1] = clamp(Math.round(g0 * ratio), 0, 255);
        rgba[p + 2] = clamp(Math.round(b0 * ratio), 0, 255);
      }
    } else {
      const add = Math.round((lNext - l) * 255);
      rgba[p] = clamp(rgba[p] + add, 0, 255);
      rgba[p + 1] = clamp(rgba[p + 1] + add, 0, 255);
      rgba[p + 2] = clamp(rgba[p + 2] + add, 0, 255);
    }
  }

  return rgba;
}

export function enhance(ctx, settings, original) {
  if (!activeEnhance(settings)) return;
  const cfg = normalizeEnhance(settings);
  let correction, warning;
  if (cfg.reference) {
    correction = referenceEV(cfg.reference, measure(original));
    if (!correction) {
      warning = "底色不均、过曝或与参考差异过大，已跳过参考校色";
      delete cfg.reference;
      if (!activeEnhance(cfg)) return warning;
    }
  }
  const [red, green, blue] = correction || [0, 0, 0];
  const { width, height } = ctx.canvas;
  if (!width || !height) return;
  const image = ctx.getImageData(0, 0, width, height);
  const { data } = image;
  const hasTone =
    cfg.auto ||
    cfg.exposure !== 0 ||
    cfg.temperature !== 0 ||
    cfg.tint !== 0 ||
    cfg.contrast !== 0 ||
    cfg.shadows !== 0 ||
    Boolean(correction);
  if (hasTone) {
    const ev = cfg.exposure + (cfg.auto ? fillLight(data, width, height) : 0);
    const warmth = cfg.temperature * 0.004;
    const tint = cfg.tint * 0.002;
    const r = toneCurve(cfg, 2 ** (ev + warmth + tint + red));
    const g = toneCurve(cfg, 2 ** (ev - tint + green));
    const b = toneCurve(cfg, 2 ** (ev - warmth + tint + blue));
    for (let i = 0; i < data.length; i += 4) {
      if (!data[i + 3]) continue;
      data[i] = r[data[i]];
      data[i + 1] = g[data[i + 1]];
      data[i + 2] = b[data[i + 2]];
    }
  }
  if (cfg.clarity > 0 || cfg.sharpen > 0) {
    applyClarityAndSharpen(data, width, height, cfg.clarity, cfg.sharpen);
  }
  ctx.putImageData(image, 0, 0);
  return warning;
}

export function setupEnhance(container, onChange, getOriginal) {
  container.innerHTML = `<details class="panel-group"><summary>画质精修 <small></small></summary>
    <div class="panel-body">
    <label><input type="checkbox">自动补光</label>
    ${controls.map(([key, label, min, max, step]) => `<label class="slider-row"><span>${label}</span><input type="range" aria-label="${label}" data-tone="${key}" min="${min}" max="${max}" step="${step}" value="0"><output></output></label>`).join("")}
    <button type="button">重置精修</button>
    <details class="subtle-more" data-reference>
      <summary>同批参考校色</summary>
      <div class="subtle-more-body">
        <div class="cleanup-inpaint-actions">
          <button type="button" data-sample>以当前图为参考</button>
          <button type="button" data-clear>清除</button>
        </div>
        <p role="status"></p>
      </div>
    </details>
    </div></details>`;
  const auto = container.querySelector("input");
  const sliders = [...container.querySelectorAll("[data-tone]")];
  const summary = container.querySelector("summary small");
  const reset = container.querySelector("button");
  const sample = container.querySelector("[data-sample]");
  const clear = container.querySelector("[data-clear]");
  const status = container.querySelector("[data-reference] [role=status]");
  let reference,
    generation = 0;
  function get() {
    const result = { auto: auto.checked, reference };
    for (const input of sliders)
      result[input.dataset.tone] = input.valueAsNumber;
    return normalizeEnhance(result);
  }
  function sync(message = "") {
    auto.disabled = !!reference;
    clear.hidden = !reference;
    status.textContent = [
      message,
      reference ? "当前参考 RGB " + reference.join(" / ") : "",
    ]
      .filter(Boolean)
      .join(" · ");
    for (const input of sliders) {
      const signed = Number(input.min) < 0;
      input.nextElementSibling.value =
        (signed && input.valueAsNumber > 0 ? "+" : "") +
        input.value +
        (input.dataset.tone === "exposure" ? " EV" : "");
    }
    reset.disabled = !activeEnhance(get());
    summary.textContent = reset.disabled ? "未调整" : "已启用";
  }
  function set(settings) {
    generation++;
    sample.disabled = false;
    const state = normalizeEnhance(settings);
    reference = state.reference;
    auto.checked = state.auto;
    for (const input of sliders) input.value = state[input.dataset.tone];
    sync();
  }
  container.querySelector("details").oninput = () => {
    sync();
    onChange();
  };
  sample.onclick = async () => {
    const run = ++generation;
    sample.disabled = true;
    try {
      const original = await getOriginal();
      if (run !== generation) return;
      const candidate = measure(original);
      if (!candidate) {
        sync("取样失败，请选用四边均匀、不过曝的浅灰底原图");
        return;
      }
      reference = candidate;
      auto.checked = false;
      sync();
      onChange();
    } catch {
      if (run === generation) sync("无法读取原图，请重新选择");
    } finally {
      if (run === generation) sample.disabled = false;
    }
  };
  clear.onclick = () => {
    set({ ...get(), reference: undefined });
    onChange();
  };
  reset.onclick = () => {
    set();
    onChange();
  };
  set();
  return { get, set };
}
