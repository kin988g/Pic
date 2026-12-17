// Each control is saved as a number, never a DOM string. Old presets are neutral.
const controls = [
  ["exposure", "曝光", 2, 0.05],
  ["temperature", "色温", 100, 1],
  ["tint", "色调", 100, 1],
  ["contrast", "对比度", 100, 1],
  ["shadows", "暗部", 100, 1],
];
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function normalizeEnhance(value) {
  const result = { auto: value?.auto === true };
  if (neutral(value?.reference)) {
    result.reference = value.reference.slice();
    // Per-image auto fill would undo the common exposure target.
    result.auto = false;
  }
  for (const [key, , max, step] of controls) {
    const v = value?.[key];
    result[key] = Number.isFinite(v)
      ? Math.round(clamp(v, -max, max) * (1 / step)) / (1 / step) || 0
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
  ctx.putImageData(image, 0, 0);
  return warning;
}

export function setupEnhance(container, onChange, getOriginal) {
  container.innerHTML = `<details><summary>照片精修 <small></small></summary>
    <article>
    <label><input type="checkbox">自动补光</label>
    ${controls.map(([key, label, max, step]) => `<label>${label}<input type="range" aria-label="${label}" data-tone="${key}" min="${-max}" max="${max}" step="${step}" value="0"><output style="min-width:5em;text-align:right;font-variant-numeric:tabular-nums"></output></label>`).join("")}
    <small>自动补光按每张照片单独计算，最多增加 0.35 EV。白平衡可用色温（冷到暖）和色调（绿到洋红）微调。</small>
    <button type="button">重置精修</button>
    <div data-reference>
      <p>同批校色 · 适用于同一浅灰色布景。以当前原图四边为参考，统一曝光和白平衡。启用后关闭自动补光。</p>
      <button type="button" data-sample>用当前原图作参考</button>
      <button type="button" data-clear>清除参考</button>
      <p role="status"></p>
    </div>
    </article></details>`;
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
      input.nextElementSibling.value =
        (input.valueAsNumber > 0 ? "+" : "") +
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
