const SNAP_MODES = new Set(["auto", "horizontal", "vertical"]);
const ALPHA_THRESHOLD = 32;
const MIN_EFFECTIVE_PIXELS = 16;
const MIN_ELONGATION = 1.35;
const MIN_ROTATION_DEG = 0.8;
const PRIMARY_COMPONENT_SHARE = 0.55;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

export function normalizeDeskew(value) {
  const v = value && typeof value === "object" ? value : {};
  return {
    enabled: v.enabled === true,
    maxAngle: Number.isFinite(v.maxAngle)
      ? Math.round(clamp(v.maxAngle, 1, 45))
      : 20,
    snap: SNAP_MODES.has(v.snap) ? v.snap : "auto",
  };
}

// Wrap an angle in degrees to (-90, 90], representing the shortest signed
// rotation modulo 180 degrees for an unoriented principal axis.
function wrap90(deg) {
  let a = (((deg + 90) % 180) + 180) % 180 - 90;
  if (a <= -90) a += 180;
  return a;
}

// 8-connected component analysis on the downsampled foreground grid so small
// detached accessories (O-rings, screws) never skew the main part's principal
// axis, and balanced multi-part kit layouts are skipped safely.
function isolatePrimaryComponent(weights, gw, gh) {
  const n = gw * gh;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  let nextLabel = 0;
  let totalWeight = 0;
  let bestLabel = 0;
  let bestWeight = 0;

  for (let i = 0; i < n; i++) {
    if (weights[i] <= 0 || labels[i] !== 0) continue;
    nextLabel++;
    let head = 0;
    let tail = 0;
    labels[i] = nextLabel;
    queue[tail++] = i;
    let compWeight = 0;

    while (head < tail) {
      const p = queue[head++];
      compWeight += weights[p];
      const x = p % gw;
      const y = (p - x) / gw;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < gh ? y + 1 : gh - 1;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < gw ? x + 1 : gw - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * gw;
        for (let nx = x0; nx <= x1; nx++) {
          const q = row + nx;
          if (weights[q] > 0 && labels[q] === 0) {
            labels[q] = nextLabel;
            queue[tail++] = q;
          }
        }
      }
    }

    totalWeight += compWeight;
    if (compWeight > bestWeight) {
      bestWeight = compWeight;
      bestLabel = nextLabel;
    }
  }

  return {
    labels,
    bestLabel,
    componentCount: nextLabel,
    primaryShare: totalWeight > 0 ? bestWeight / totalWeight : 0,
  };
}

export function estimateDeskewAngle(rgba, width, height, options = {}) {
  const cfg = normalizeDeskew(options);
  if (
    !rgba ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    rgba.length < width * height * 4
  ) {
    return { angle: 0, confidence: 0, reason: "isotropic" };
  }

  const step = Math.max(1, Math.floor(Math.max(width, height) / 240));
  const gw = Math.ceil(width / step);
  const gh = Math.ceil(height / step);
  const weights = new Float32Array(gw * gh);
  let totalCount = 0;

  for (let gy = 0; gy < gh; gy++) {
    const y = gy * step;
    const row = y * width;
    const gRow = gy * gw;
    for (let gx = 0; gx < gw; gx++) {
      const x = gx * step;
      const a = rgba[(row + x) * 4 + 3];
      if (a < ALPHA_THRESHOLD) continue;
      weights[gRow + gx] = a / 255;
      totalCount++;
    }
  }

  if (totalCount < MIN_EFFECTIVE_PIXELS) {
    return { angle: 0, confidence: 0, reason: "isotropic" };
  }

  const { labels, bestLabel, componentCount, primaryShare } =
    isolatePrimaryComponent(weights, gw, gh);

  if (componentCount > 1 && primaryShare < PRIMARY_COMPONENT_SHARE) {
    return { angle: 0, confidence: 0, reason: "multi-part" };
  }

  let count = 0;
  let wSum = 0;
  let sumX = 0;
  let sumY = 0;

  for (let gy = 0; gy < gh; gy++) {
    const gRow = gy * gw;
    const y = gy * step;
    for (let gx = 0; gx < gw; gx++) {
      const idx = gRow + gx;
      if (labels[idx] !== bestLabel) continue;
      const w = weights[idx];
      count++;
      wSum += w;
      sumX += gx * step * w;
      sumY += y * w;
    }
  }

  if (count < MIN_EFFECTIVE_PIXELS || wSum <= 0) {
    return { angle: 0, confidence: 0, reason: "isotropic" };
  }

  const cx = sumX / wSum;
  const cy = sumY / wSum;
  let mu20 = 0;
  let mu02 = 0;
  let mu11 = 0;

  for (let gy = 0; gy < gh; gy++) {
    const gRow = gy * gw;
    const dy = gy * step - cy;
    for (let gx = 0; gx < gw; gx++) {
      const idx = gRow + gx;
      if (labels[idx] !== bestLabel) continue;
      const w = weights[idx];
      const dx = gx * step - cx;
      mu20 += w * dx * dx;
      mu02 += w * dy * dy;
      mu11 += w * dx * dy;
    }
  }

  mu20 /= wSum;
  mu02 /= wSum;
  mu11 /= wSum;

  const trace = mu20 + mu02;
  const diff = mu20 - mu02;
  const disc = Math.hypot(diff, 2 * mu11);
  const lambda1 = 0.5 * (trace + disc);
  const lambda2 = Math.max(0, 0.5 * (trace - disc));

  if (lambda1 <= 1e-6) {
    return { angle: 0, confidence: 0, reason: "isotropic" };
  }

  const elongation = Math.sqrt(lambda1 / Math.max(lambda2, 1e-6));
  if (!Number.isFinite(elongation) || elongation < MIN_ELONGATION) {
    return {
      angle: 0,
      confidence: 0,
      reason: "isotropic",
      elongation: Number.isFinite(elongation)
        ? Number(elongation.toFixed(3))
        : 1,
    };
  }

  const theta = (0.5 * Math.atan2(2 * mu11, mu20 - mu02) * 180) / Math.PI;
  const deltaH = wrap90(-theta);
  const deltaV = wrap90(90 - theta);
  const delta =
    cfg.snap === "horizontal"
      ? deltaH
      : cfg.snap === "vertical"
        ? deltaV
        : Math.abs(deltaH) <= Math.abs(deltaV)
          ? deltaH
          : deltaV;

  const confidence = Number(
    clamp((elongation - MIN_ELONGATION) / 2.65, 0.1, 1).toFixed(3),
  );
  const roundedElongation = Number(elongation.toFixed(3));

  if (Math.abs(delta) < MIN_ROTATION_DEG) {
    return {
      angle: 0,
      confidence,
      reason: "aligned",
      elongation: roundedElongation,
    };
  }

  if (Math.abs(delta) > cfg.maxAngle) {
    return {
      angle: 0,
      confidence,
      reason: "exceeds-max-angle",
      elongation: roundedElongation,
    };
  }

  return {
    angle: Number(delta.toFixed(2)) || 0,
    confidence,
    reason: "ok",
    elongation: roundedElongation,
  };
}

export function applyDeskewCanvas(
  sourceCanvas,
  angleDeg,
  createCanvas = () => document.createElement("canvas"),
) {
  if (!sourceCanvas || !Number.isFinite(angleDeg) || Math.abs(angleDeg) < 0.05) {
    return sourceCanvas;
  }
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  if (!sw || !sh) return sourceCanvas;

  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const dw = Math.max(1, Math.ceil(sw * cos + sh * sin));
  const dh = Math.max(1, Math.ceil(sw * sin + sh * cos));

  const out = createCanvas();
  out.width = dw;
  out.height = dh;
  const ctx = out.getContext("2d");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.translate(dw / 2, dh / 2);
  ctx.rotate(rad);
  ctx.drawImage(sourceCanvas, -sw / 2, -sh / 2);
  return out;
}

export function setupDeskew(container, onChange) {
  container.innerHTML = `<details class="panel-group">
    <summary>自动纠偏 <small data-deskew-badge>未启用</small></summary>
    <div class="panel-body">
      <label><input type="checkbox" data-deskew="enabled">启用水平/垂直自动摆正</label>
      <div hidden class="panel-sub">
        <label>方向<select data-deskew="snap">
          <option value="auto">自动就近</option>
          <option value="horizontal">水平拉平</option>
          <option value="vertical">垂直拉直</option>
        </select></label>
        <label class="slider-row"><span>最大角度</span><input type="range" aria-label="最大允许纠偏角度" data-deskew="maxAngle" min="5" max="45" step="1"><output></output></label>
      </div>
    </div>
  </details>`;

  const badge = container.querySelector("[data-deskew-badge]");
  const enabled = container.querySelector('[data-deskew="enabled"]');
  const panel = container.querySelector(".panel-sub");
  const snap = container.querySelector('[data-deskew="snap"]');
  const maxAngle = container.querySelector('[data-deskew="maxAngle"]');

  function sync() {
    panel.hidden = !enabled.checked;
    maxAngle.nextElementSibling.value = maxAngle.value + "°";
    if (badge) {
      badge.textContent = enabled.checked ? `±${maxAngle.value}°` : "未启用";
    }
  }

  function get() {
    return normalizeDeskew({
      enabled: enabled.checked,
      snap: snap.value,
      maxAngle: maxAngle.valueAsNumber,
    });
  }

  function set(value) {
    const data = normalizeDeskew(value);
    enabled.checked = data.enabled;
    snap.value = data.snap;
    maxAngle.value = String(clamp(data.maxAngle, 5, 45));
    sync();
  }

  container.oninput = () => {
    sync();
    onChange();
  };

  set();
  return { get, set };
}
