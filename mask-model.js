// Coordinates follow the unplaced photo. Brush diameter is a fraction of its
// shorter edge, so a circular stroke stays circular on portrait and landscape.
export const strokeLimit = 500;
export const pointLimit = 1000;
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));

export function normalizeMask(value) {
  if (!Array.isArray(value)) return [];
  const strokes = [];
  for (const row of value.slice(0, strokeLimit)) {
    if (
      !["erase", "restore"].includes(row?.tool) ||
      !Array.isArray(row.points) ||
      !Number.isFinite(row.diameter) ||
      row.diameter <= 0
    )
      continue;
    const points = row.points
      .slice(0, pointLimit)
      .filter(
        (p) =>
          Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]),
      )
      .map(([x, y]) => [clamp(x, 0, 1), clamp(y, 0, 1)]);
    if (points.length)
      strokes.push({
        tool: row.tool,
        diameter: clamp(row.diameter, 0.001, 0.5),
        feather: Number.isFinite(row.feather) ? clamp(row.feather, 0, 1) : 0,
        points,
      });
  }
  return strokes;
}

export function paintStroke(ctx, original, stroke, scratch) {
  const { width: w, height: h } = ctx.canvas;
  const diameter = Math.max(1, Math.min(w, h) * stroke.diameter);
  const pad = diameter / 2 + 2;
  const xs = stroke.points.map((p) => p[0] * w);
  const ys = stroke.points.map((p) => p[1] * h);
  const x = Math.max(0, Math.floor(Math.min(...xs) - pad));
  const y = Math.max(0, Math.floor(Math.min(...ys) - pad));
  const sw = Math.min(w, Math.ceil(Math.max(...xs) + pad)) - x;
  const sh = Math.min(h, Math.ceil(Math.max(...ys) + pad)) - y;
  // Limit compositing to this stroke's bounding box.
  scratch.width = sw;
  scratch.height = sh;
  const g = scratch.getContext("2d");
  g.lineJoin = g.lineCap = "round";
  g.beginPath();
  g.moveTo(xs[0] - x, ys[0] - y);
  for (let i = 1; i < xs.length; i++) g.lineTo(xs[i] - x, ys[i] - y);
  // A zero-length path is invisible in some browsers, so give taps a tiny segment.
  g.lineTo(xs.at(-1) - x + 0.01, ys.at(-1) - y);
  // Sum concentric translucent outlines, independent of pointer event density.
  const levels = 1 + Math.min(31, Math.ceil((diameter * stroke.feather) / 2));
  g.globalCompositeOperation = "lighter";
  g.globalAlpha = Math.ceil(255 / levels) / 255;
  for (let i = 0; i < levels; i++) {
    g.lineWidth = Math.max(1, diameter * (1 - (stroke.feather * i) / levels));
    g.stroke();
  }
  ctx.save();
  ctx.resetTransform();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "destination-out";
  ctx.drawImage(scratch, x, y);
  if (stroke.tool === "restore") {
    // Result = old * (1 - brush) + original * brush, including source alpha.
    g.globalAlpha = 1;
    g.globalCompositeOperation = "source-in";
    g.drawImage(original, -x, -y, w, h);
    ctx.globalCompositeOperation = "lighter";
    ctx.drawImage(scratch, x, y);
  }
  ctx.restore();
}

export function applyMask(ctx, original, value) {
  const strokes = normalizeMask(value);
  if (!strokes.length) return;
  const scratch = document.createElement("canvas");
  for (const stroke of strokes) paintStroke(ctx, original, stroke, scratch);
  scratch.width = 0;
}

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];

// Convert RGBA image buffer to NCHW planar float32 RGB tensor.
// Supports:
// - "centered": x / 255 - 0.5 (RMBG-1.4, IS-Net)
// - "imagenet": (x / 255 - mean) / std (BiRefNet)
// - "imagenet-peak": (x / peak - mean) / std (U²-Net legacy normalization)
export function toPlanarRGB(rgba, width, norm = "centered", height = width) {
  const pixels = width * height;
  const rgb = new Float32Array(pixels * 3);
  if (norm === "centered") {
    for (let c = 0; c < 3; c++)
      for (let i = 0; i < pixels; i++)
        rgb[i + c * pixels] = rgba[i * 4 + c] / 255 - 0.5;
    return rgb;
  }
  if (norm === "imagenet") {
    for (let c = 0; c < 3; c++) {
      const mean = IMAGENET_MEAN[c];
      const sd = IMAGENET_STD[c];
      for (let i = 0; i < pixels; i++)
        rgb[i + c * pixels] = (rgba[i * 4 + c] / 255 - mean) / sd;
    }
    return rgb;
  }
  if (norm === "imagenet-peak") {
    let peak = 1;
    for (let i = 0; i < pixels * 4; i += 4)
      peak = Math.max(peak, rgba[i], rgba[i + 1], rgba[i + 2]);
    for (let c = 0; c < 3; c++) {
      const mean = IMAGENET_MEAN[c];
      const sd = IMAGENET_STD[c];
      for (let i = 0; i < pixels; i++)
        rgb[i + c * pixels] = (rgba[i * 4 + c] / peak - mean) / sd;
    }
    return rgb;
  }
  throw Error("不支持的归一化模式：" + norm);
}

const sigmoid = (x) => 1 / (1 + Math.exp(-x));

// Convert raw model saliency/logits output into an 8-bit alpha mask.
// Automatically applies sigmoid when output looks like unbounded logits
// (crosses negative values and extends beyond (-1, 2)), while preserving
// exact min-max stretching for [0, 1] probability outputs.
export function toMask(output, size, opts = {}) {
  const length =
    Number.isInteger(size) && size > 0
      ? Math.min(output.length, size * size)
      : output.length;
  if (!length) throw Error("未检测到明确的主体");

  let rawMin = Infinity;
  let rawMax = -Infinity;
  for (let i = 0; i < length; i++) {
    const v = output[i];
    if (!Number.isFinite(v)) continue;
    if (v < rawMin) rawMin = v;
    if (v > rawMax) rawMax = v;
  }
  if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax))
    throw Error("未检测到明确的主体");

  const mode = opts?.applySigmoid ?? "auto";
  const useSigmoid =
    mode === true ||
    (mode !== false && rawMin < 0 && (rawMax > 2 || rawMin < -1));

  const min = useSigmoid ? sigmoid(rawMin) : rawMin;
  const max = useSigmoid ? sigmoid(rawMax) : rawMax;
  const span = max - min;
  if (!(span > 0.001)) throw Error("未检测到明确的主体");

  const alpha = new Uint8ClampedArray(length);
  if (useSigmoid) {
    for (let i = 0; i < length; i++) {
      const v = Number.isFinite(output[i]) ? output[i] : rawMin;
      alpha[i] = (255 * (sigmoid(v) - min)) / span;
    }
  } else {
    for (let i = 0; i < length; i++) {
      const v = Number.isFinite(output[i]) ? output[i] : rawMin;
      alpha[i] = (255 * (v - min)) / span;
    }
  }
  return alpha;
}

function readMetaMap(names, rawMeta) {
  const map = {};
  if (!rawMeta) return map;
  if (Array.isArray(rawMeta)) {
    for (let i = 0; i < names.length; i++) {
      if (rawMeta[i]) map[names[i]] = rawMeta[i];
    }
  } else if (typeof rawMeta === "object") {
    Object.assign(map, rawMeta);
  }
  return map;
}

/**
 * Inspect an ONNX matting session's input/output metadata to handle real-world
 * community exports of BiRefNet / BEN2 / IS-Net / RMBG:
 * - Auto-detects fixed square input resolution (e.g. 512 or 1024) when static.
 * - Selects the final high-resolution mask output tensor even when the model
 *   exports deep-supervision side outputs (e.g. [side1..side5, output]).
 */
export function resolveMattingIO(session, fallbackSize = 1024) {
  const inputNames = session?.inputNames || [];
  const outputNames = session?.outputNames || [];
  const inputName = inputNames[0] || "input";

  const inMeta = readMetaMap(inputNames, session?.inputMetadata);
  const outMeta = readMetaMap(outputNames, session?.outputMetadata);

  let inferWidth = fallbackSize;
  let inferHeight = fallbackSize;
  const inShape = Array.isArray(inMeta[inputName]?.shape)
    ? inMeta[inputName].shape
    : [];
  if (inShape.length === 4) {
    const h = Number(inShape[2]);
    const w = Number(inShape[3]);
    if (Number.isInteger(h) && h >= 128 && h <= 2048) inferHeight = h;
    if (Number.isInteger(w) && w >= 128 && w <= 2048) inferWidth = w;
  }

  let outputName = outputNames[0] || "output";
  if (outputNames.length > 1) {
    // Prefer explicitly named final mask outputs first.
    const namedFinal = outputNames.find((n) =>
      /^(output|alpha|mask|matte|pred|preds|sigmoid|final|fg|d0)$/i.test(
        String(n).trim(),
      ),
    );
    if (namedFinal) {
      outputName = namedFinal;
    } else {
      // Check output metadata for spatial dims matching the inference size.
      // For BiRefNet/BEN2 deep-supervision exports, auxiliary heads are lower-res
      // or listed before the final refined map; pick the highest-res matching output,
      // breaking ties toward the last matching output unless named like d0/out0.
      let bestName = null;
      let bestArea = -1;
      for (const name of outputNames) {
        const shape = Array.isArray(outMeta[name]?.shape)
          ? outMeta[name].shape
          : [];
        if (shape.length === 4) {
          const oh = Number(shape[2]);
          const ow = Number(shape[3]);
          if (Number.isInteger(oh) && Number.isInteger(ow) && oh > 0 && ow > 0) {
            const area = oh * ow;
            if (area > bestArea) {
              bestArea = area;
              bestName = name;
            }
          }
        }
      }
      if (bestName) {
        outputName = bestName;
      } else {
        // Fallback heuristic: BiRefNet/BEN2 deep-supervision ONNX exports typically
        // append the final refined map last unless IS-Net style d0..d6 is used.
        const isDSeries = outputNames.every((n) => /^d\d+$/i.test(n));
        outputName = isDSeries ? outputNames[0] : outputNames[outputNames.length - 1];
      }
    }
  }

  return { inputName, outputName, inferWidth, inferHeight };
}

export function resizeSquareRGBA(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const dst = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * fx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * fx;
        out[dst + c] = Math.round(top + (bot - top) * fy);
      }
    }
  }
  return out;
}

export function resizeAlphaMap(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const top = src[row0 + x0] + (src[row0 + x1] - src[row0 + x0]) * fx;
      const bot = src[row1 + x0] + (src[row1 + x1] - src[row1 + x0]) * fx;
      out[dstRow + x] = Math.round(top + (bot - top) * fy);
    }
  }
  return out;
}
