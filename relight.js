// Physical Studio Relight & Ambient Environment Light Wrap engine.
// - Automatically routes to local RTX 3090 IC-Light (SD1.5 FP16 physical
//   relighting) when GPU Sidecar is connected with `relight` capability.
// - Seamlessly falls back to built-in 2.5D silhouette distance-field normal +
//   micro-relief studio relighting & ambient light wrap when offline.

import {
  bytesToBase64,
  hasBridgeCapability,
  invokeBridgeTask,
} from "./ai-bridge.js";

const VALID_PRESETS = new Set(["off", "dark-rim", "studio-soft", "metallic", "sculpt"]);

export const RELIGHT_PRESETS = Object.freeze({
  off: { strength: 0, angle: -45, rim: 0, wrap: 0 },
  "dark-rim": { strength: 38, angle: -42, rim: 54, wrap: 22 },
  "studio-soft": { strength: 26, angle: -48, rim: 16, wrap: 16 },
  metallic: { strength: 48, angle: -40, rim: 56, wrap: 20 },
  sculpt: { strength: 52, angle: -35, rim: 36, wrap: 18 },
});

export const DEFAULT_RELIGHT = Object.freeze({
  preset: "off",
  strength: 0,
  angle: -45,
  rim: 0,
  wrap: 0,
});

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const smoothstep = (edge0, edge1, x) => {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
};

export function normalizeRelight(value) {
  const v = value && typeof value === "object" ? value : {};
  const preset = VALID_PRESETS.has(v.preset) ? v.preset : "off";
  const base = RELIGHT_PRESETS[preset];
  const strength =
    typeof v.strength === "number" && Number.isFinite(v.strength)
      ? Math.round(clamp(v.strength, 0, 100))
      : base.strength;
  const angle =
    typeof v.angle === "number" && Number.isFinite(v.angle)
      ? Math.round(clamp(v.angle, -180, 180))
      : base.angle;
  const rim =
    typeof v.rim === "number" && Number.isFinite(v.rim)
      ? Math.round(clamp(v.rim, 0, 100))
      : base.rim;
  const wrap =
    typeof v.wrap === "number" && Number.isFinite(v.wrap)
      ? Math.round(clamp(v.wrap, 0, 100))
      : base.wrap;
  return { preset, strength, angle, rim, wrap };
}

export function activeRelight(value) {
  const r = normalizeRelight(value);
  return r.preset !== "off" && (r.strength > 0 || r.rim > 0 || r.wrap > 0);
}

export function parseHexRgb(hex) {
  if (typeof hex !== "string") return [255, 255, 255];
  const s = hex.trim().replace(/^#/, "");
  if (s.length === 3 && /^[0-9a-fA-F]{3}$/.test(s)) {
    return [
      parseInt(s[0] + s[0], 16),
      parseInt(s[1] + s[1], 16),
      parseInt(s[2] + s[2], 16),
    ];
  }
  if (s.length === 6 && /^[0-9a-fA-F]{6}$/.test(s)) {
    return [
      parseInt(s.slice(0, 2), 16),
      parseInt(s.slice(2, 4), 16),
      parseInt(s.slice(4, 6), 16),
    ];
  }
  return [255, 255, 255];
}

export function resolveEnvColor(bg, bgStyle = "solid") {
  if (bgStyle === "radial-dark") return [36, 41, 49];
  if (bgStyle === "radial-light") return [232, 236, 242];
  return parseHexRgb(bg);
}

/**
 * Fast 2-pass Chamfer interior distance transform from the silhouette edge
 * (pixels with alpha < 128 have distance 0). Clamped at `maxDist` for
 * predictable bevel curvature regardless of product thickness.
 */
export function computeInteriorDistance(rgba, width, height, maxDist = 24) {
  const n = width * height;
  const dist = new Float32Array(n);
  const INF = maxDist + 2;

  for (let i = 0; i < n; i++) {
    dist[i] = rgba[i * 4 + 3] >= 128 ? INF : 0;
  }

  // Forward pass (top-left -> bottom-right)
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        // Treat canvas frame border as touching outside only if adjacent pixel is transparent;
        // otherwise keep full interior distance so cropped edges don't get fake rim light.
      }
      if (x > 0) d = Math.min(d, dist[idx - 1] + 1);
      if (y > 0) {
        d = Math.min(d, dist[idx - width] + 1);
        if (x > 0) d = Math.min(d, dist[idx - width - 1] + 1.4142);
        if (x + 1 < width) d = Math.min(d, dist[idx - width + 1] + 1.4142);
      }
      dist[idx] = d;
    }
  }

  // Backward pass (bottom-right -> top-left)
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x--) {
      const idx = row + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x + 1 < width) d = Math.min(d, dist[idx + 1] + 1);
      if (y + 1 < height) {
        d = Math.min(d, dist[idx + width] + 1);
        if (x + 1 < width) d = Math.min(d, dist[idx + width + 1] + 1.4142);
        if (x > 0) d = Math.min(d, dist[idx + width - 1] + 1.4142);
      }
      dist[idx] = Math.min(d, maxDist);
    }
  }

  return dist;
}

/**
 * Pure pixel-level 2.5D Studio Relight + Fresnel Rim + Ambient Light Wrap.
 * Mutates `rgba` in-place while strictly preserving alpha and transparent pixels.
 */
export function applyRelight(
  rgba,
  width,
  height,
  settings,
  envColor = [255, 255, 255],
) {
  const cfg = normalizeRelight(settings);
  if (cfg.preset === "off" || (cfg.strength <= 0 && cfg.rim <= 0 && cfg.wrap <= 0)) {
    return rgba;
  }
  const w = Math.max(0, Math.floor(Number(width) || 0));
  const h = Math.max(0, Math.floor(Number(height) || 0));
  const n = w * h;
  if (!n || !rgba || rgba.length < n * 4) return rgba;

  const strength = cfg.strength / 100;
  const rimAmt = cfg.rim / 100;
  const wrapAmt = cfg.wrap / 100;

  // Check if subject actually has opaque pixels and find bounding box
  let hasForeground = false;
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (rgba[(row + x) * 4 + 3] >= 16) {
        hasForeground = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!hasForeground) return rgba;

  const bboxW = Math.max(1, maxX - minX + 1);
  const bboxH = Math.max(1, maxY - minY + 1);
  const scaleRef = Math.max(bboxW, bboxH);
  const bevelRadius = clamp(Math.round(scaleRef * 0.035), 8, 28);
  const rimWidth = clamp(Math.round(scaleRef * 0.022), 4, 18);
  const wrapWidth = clamp(Math.round(scaleRef * 0.012), 2, 8);

  const dist = computeInteriorDistance(rgba, w, h, bevelRadius);

  // Precompute normalized luminance field for micro-relief normal estimation
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    if (rgba[o + 3] === 0) continue;
    lum[i] = (0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]) / 255;
  }

  // Directional key light vector using intuitive studio clock coordinates:
  //   0° = straight top overhead, -45° = classic top-left softbox, +45° = top-right.
  // Screen coordinates have +x right, +y down, so top is -y and left is -x.
  const rad = (cfg.angle * Math.PI) / 180;
  const lx = Math.sin(rad) * 0.78;
  const ly = -Math.cos(rad) * 0.78;
  const lz = 0.625; // elevated front-key softbox

  // Half-vector between light L and viewer V=(0,0,1) for Blinn-Phong specular
  const hLen = Math.hypot(lx, ly, lz + 1) || 1;
  const hx = lx / hLen;
  const hy = ly / hLen;
  const hz = (lz + 1) / hLen;

  // Rim light aligned slightly higher along the key direction to sculpt dark edges
  const rimRad = rad - Math.PI * 0.08;
  const rx = Math.sin(rimRad);
  const ry = -Math.cos(rimRad);

  const envR = clamp(Number(envColor?.[0]) || 0, 0, 255);
  const envG = clamp(Number(envColor?.[1]) || 0, 0, 255);
  const envB = clamp(Number(envColor?.[2]) || 0, 0, 255);
  const envLum = (0.299 * envR + 0.587 * envG + 0.114 * envB) / 255;
  const isDarkEnv = envLum < 0.38;
  const isMetallic = cfg.preset === "metallic";
  // Exact front-facing neutral diffuse center so flat product bodies keep stable
  // albedo without globally brightening dark anodized hardware.
  const diffuseCenter = (lz + 0.4) / 1.4;

  // Cool-white crisp studio rim tint on dark backdrops; neutral crisp tint for metallic
  const rimColorR = isDarkEnv ? 226 : isMetallic ? 244 : 255;
  const rimColorG = isDarkEnv ? 236 : isMetallic ? 248 : 252;
  const rimColorB = isDarkEnv ? 250 : isMetallic ? 255 : 246;
  const specPow = isMetallic ? 22 : 16;
  const specGain = isMetallic ? 30 : 22;
  const maxWrapAlpha = envLum > 0.65 ? 0.16 : 0.26;

  for (let y = minY; y <= maxY; y++) {
    const row = y * w;
    const yUp = Math.max(0, y - 1) * w;
    const yDn = Math.min(h - 1, y + 1) * w;

    for (let x = minX; x <= maxX; x++) {
      const idx = row + x;
      const o = idx * 4;
      const a = rgba[o + 3];
      if (a === 0) continue;

      const xL = Math.max(0, x - 1);
      const xR = Math.min(w - 1, x + 1);
      const d = dist[idx];

      // 1. Outward silhouette bevel normal from interior distance field
      // Distance increases inward, so outward normal points along -grad(dist).
      const ddx = (dist[row + xR] - dist[row + xL]) * 0.5;
      const ddy = (dist[yDn + x] - dist[yUp + x]) * 0.5;
      const bevelFactor = 1 - smoothstep(0, bevelRadius, d);
      const silNx = -ddx * bevelFactor * 0.9;
      const silNy = -ddy * bevelFactor * 0.9;

      // 2. Micro-relief normal from local luminance gradient (clamped to suppress sensor noise)
      const gLumX = (lum[row + xR] - lum[row + xL]) * 0.5;
      const gLumY = (lum[yDn + x] - lum[yUp + x]) * 0.5;
      const gradMag = Math.hypot(gLumX, gLumY);
      const reliefGate = smoothstep(0.012, 0.045, gradMag);
      const relNx = clamp(-gLumX * 1.6 * reliefGate, -0.45, 0.45);
      const relNy = clamp(-gLumY * 1.6 * reliefGate, -0.45, 0.45);

      // 3. Macro-form gentle dome gradient across the object's bounding box
      const ux = ((x - minX) / bboxW - 0.5) * 2;
      const uy = ((y - minY) / bboxH - 0.5) * 2;
      const macroNx = ux * 0.32;
      const macroNy = uy * 0.32;

      let nx = silNx + relNx + macroNx;
      let ny = silNy + relNy + macroNy;
      const nXY2 = nx * nx + ny * ny;
      let nz = nXY2 < 0.96 ? Math.sqrt(1 - nXY2) : 0.2;
      const invN = 1 / Math.hypot(nx, ny, nz);
      nx *= invN;
      ny *= invN;
      nz *= invN;

      let r = rgba[o];
      let g = rgba[o + 1];
      let b = rgba[o + 2];

      // A. Hue-preserving directional studio key + soft specular sculpt
      if (strength > 0) {
        const ndl = nx * lx + ny * ly + nz * lz;
        // Wrapped diffuse centered on neutral front-facing plane to preserve dark albedo
        const diffuse = clamp((ndl + 0.4) / 1.4, 0, 1);
        const shadeDelta = (diffuse - diffuseCenter) * 0.46 * strength;

        // Soft-knee gain protects highlights from hard clipping and preserves hue
        const gain = 1 + shadeDelta;
        const maxC = Math.max(r, g, b);
        if (gain > 1 && maxC > 180) {
          const headroom = (255 - maxC) / 75;
          const dampedGain = 1 + (gain - 1) * clamp(headroom, 0.18, 1);
          r *= dampedGain;
          g *= dampedGain;
          b *= dampedGain;
        } else {
          r *= gain;
          g *= gain;
          b *= gain;
        }

        // Subtle Blinn-Phong studio specular highlight on lit relief/bevel
        const ndh = Math.max(0, nx * hx + ny * hy + nz * hz);
        const spec =
          Math.pow(ndh, specPow) * specGain * strength * (0.25 + 0.75 * bevelFactor);
        if (spec > 0.2) {
          const rolloff = 1 - Math.max(r, g, b) / 280;
          const add = spec * Math.max(0.15, rolloff);
          r += add;
          g += add;
          b += add;
        }
      }

      // B. Grazing-angle Fresnel studio rim light near silhouette edge
      if (rimAmt > 0 && d <= rimWidth) {
        const edgeBand = 1 - smoothstep(0.5, rimWidth, d);
        const fresnel = Math.pow(clamp(1 - nz, 0, 1), 1.35);
        // Stronger rim on the key-light side, softer subtle separation on opposite side
        const dirAlign = clamp(nx * rx + ny * ry, -1, 1);
        const sideWeight = 0.28 + 0.72 * smoothstep(-0.35, 0.85, dirAlign);
        const rimAlpha = clamp(
          edgeBand * (0.35 + 0.65 * fresnel) * sideWeight * rimAmt * 0.55,
          0,
          0.55,
        );
        if (rimAlpha > 0.002) {
          // Screen-style additive blend so rim light never muddies colors
          r = r + (rimColorR - r) * rimAlpha * (1 - r / 310);
          g = g + (rimColorG - g) * rimAlpha * (1 - g / 310);
          b = b + (rimColorB - b) * rimAlpha * (1 - b / 310);
        }
      }

      // C. Subtle Environment Light Wrap in outer 2..8px silhouette edge
      if (wrapAmt > 0 && d <= wrapWidth) {
        const wrapBand = 1 - smoothstep(0, wrapWidth, d);
        const wrapAlpha = clamp(wrapBand * wrapAmt * maxWrapAlpha, 0, maxWrapAlpha);
        if (wrapAlpha > 0.002) {
          r = r * (1 - wrapAlpha) + envR * wrapAlpha;
          g = g * (1 - wrapAlpha) + envG * wrapAlpha;
          b = b * (1 - wrapAlpha) + envB * wrapAlpha;
        }
      }

      rgba[o] = clamp(Math.round(r), 0, 255);
      rgba[o + 1] = clamp(Math.round(g), 0, 255);
      rgba[o + 2] = clamp(Math.round(b), 0, 255);
    }
  }

  return rgba;
}

const RELIGHT_CACHE_LIMIT = 8;
const relightCache = new Map();
let activeRelightEngine = "local-2.5d";

function fingerprintRgba(rgba, width, height) {
  let h = 2166136261 ^ width ^ (height << 16);
  const step = Math.max(4, Math.floor(rgba.length / 256) & ~3);
  for (let i = 0; i < rgba.length; i += step) {
    h = Math.imul(h ^ rgba[i], 16777619);
    h = Math.imul(h ^ rgba[i + 1], 16777619);
    h = Math.imul(h ^ rgba[i + 2], 16777619);
    h = Math.imul(h ^ rgba[i + 3], 16777619);
  }
  return (h >>> 0).toString(36);
}

export function clearRelightCache() {
  relightCache.clear();
}

export function lastRelightEngine() {
  return activeRelightEngine;
}

/**
 * Smart async relight entry point:
 * - Uses local RTX 3090 IC-Light physical relighting via GPU Sidecar when
 *   connected (`hasBridgeCapability("relight")`), with bounded LRU caching.
 * - Transparently falls back to instant local 2.5D studio relight otherwise.
 */
export async function applyRelightSmart(
  rgba,
  width,
  height,
  settings,
  envColor = [255, 255, 255],
  { forceLocal25D = false } = {},
) {
  const cfg = normalizeRelight(settings);
  if (!activeRelight(cfg) || width <= 0 || height <= 0) {
    return { engine: "off", rgba };
  }

  if (!forceLocal25D && hasBridgeCapability("relight")) {
    const env = Array.isArray(envColor) ? envColor : parseHexRgb(envColor);
    const key = [
      width,
      height,
      cfg.preset,
      cfg.strength,
      cfg.angle,
      cfg.rim,
      cfg.wrap,
      env.join(","),
      fingerprintRgba(rgba, width, height),
    ].join("|");

    const cached = relightCache.get(key);
    if (cached && cached.length === rgba.length) {
      relightCache.delete(key);
      relightCache.set(key, cached);
      rgba.set(cached);
      activeRelightEngine = "ic-light";
      return { engine: "ic-light", cached: true, rgba };
    }

    const res = await invokeBridgeTask("relight", {
      width,
      height,
      rgbaBase64: bytesToBase64(rgba),
      preset: cfg.preset,
      strength: cfg.strength,
      angle: cfg.angle,
      rim: cfg.rim,
      wrap: cfg.wrap,
      envColor: env,
    });

    if (res && res.rgba.length === rgba.length) {
      rgba.set(res.rgba);
      relightCache.set(key, new Uint8ClampedArray(res.rgba));
      while (relightCache.size > RELIGHT_CACHE_LIMIT) {
        const oldest = relightCache.keys().next().value;
        relightCache.delete(oldest);
      }
      activeRelightEngine = "ic-light";
      return { engine: "ic-light", elapsedMs: res.elapsedMs, rgba };
    }
  }

  applyRelight(rgba, width, height, cfg, envColor);
  activeRelightEngine = "local-2.5d";
  return { engine: "local-2.5d", rgba };
}

export function setupRelight(container, refresh) {
  container.innerHTML = `<details class="panel-group relight-panel">
    <summary>棚拍重打光 <small></small></summary>
    <div class="panel-body relight-body">
      <label>模式<select data-relight="preset">
        <option value="off">关闭</option>
        <option value="dark-rim">深底轮廓光</option>
        <option value="studio-soft">浅底柔棚光</option>
        <option value="metallic">金属质感反射</option>
        <option value="sculpt">强立体塑形</option>
      </select></label>
      <div class="relight-fields" hidden>
        <label class="slider-row"><span>主光</span><input type="range" aria-label="主光塑形" data-relight="strength" min="0" max="100" step="1"><output></output></label>
        <label class="slider-row"><span>角度</span><input type="range" aria-label="光源方向" data-relight="angle" min="-180" max="180" step="5"><output></output></label>
        <label class="slider-row"><span>轮廓光</span><input type="range" aria-label="边缘轮廓光" data-relight="rim" min="0" max="100" step="1"><output></output></label>
        <label class="slider-row"><span>环境融合</span><input type="range" aria-label="背景环境光融合" data-relight="wrap" min="0" max="100" step="1"><output></output></label>
      </div>
    </div>
  </details>`;

  const details = container.querySelector("details");
  const badge = container.querySelector("summary small");
  const fields = container.querySelector(".relight-fields");
  const presetEl = container.querySelector('[data-relight="preset"]');
  const strengthEl = container.querySelector('[data-relight="strength"]');
  const angleEl = container.querySelector('[data-relight="angle"]');
  const rimEl = container.querySelector('[data-relight="rim"]');
  const wrapEl = container.querySelector('[data-relight="wrap"]');

  const labels = {
    off: "未启用",
    "dark-rim": "深底轮廓光",
    "studio-soft": "浅底柔棚光",
    metallic: "金属反射光",
    sculpt: "立体塑形",
  };

  function sync() {
    const preset = presetEl.value;
    const on = preset !== "off";
    fields.hidden = !on;
    badge.textContent = labels[preset] || "未启用";
    strengthEl.nextElementSibling.value = strengthEl.value + "%";
    angleEl.nextElementSibling.value = angleEl.value + "°";
    rimEl.nextElementSibling.value = rimEl.value + "%";
    wrapEl.nextElementSibling.value = wrapEl.value + "%";
  }

  function get() {
    return normalizeRelight({
      preset: presetEl.value,
      strength: strengthEl.valueAsNumber,
      angle: angleEl.valueAsNumber,
      rim: rimEl.valueAsNumber,
      wrap: wrapEl.valueAsNumber,
    });
  }

  function set(value) {
    const data = normalizeRelight(value);
    presetEl.value = data.preset;
    strengthEl.value = String(data.strength);
    angleEl.value = String(data.angle);
    rimEl.value = String(data.rim);
    wrapEl.value = String(data.wrap);
    if (data.preset !== "off") details.open = true;
    sync();
  }

  presetEl.oninput = () => {
    const p = RELIGHT_PRESETS[presetEl.value] || RELIGHT_PRESETS.off;
    strengthEl.value = String(p.strength);
    angleEl.value = String(p.angle);
    rimEl.value = String(p.rim);
    wrapEl.value = String(p.wrap);
    sync();
    refresh();
  };

  for (const el of [strengthEl, angleEl, rimEl, wrapEl]) {
    el.oninput = () => {
      sync();
      refresh();
    };
  }

  set(DEFAULT_RELIGHT);
  return { get, set };
}
