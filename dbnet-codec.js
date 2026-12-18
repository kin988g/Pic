// Pure PaddleOCR DBNet (v4/v5 mobile det ONNX) preprocessing, probability-map
// connected-component postprocessing (with DBNet unclip expansion), and
// Tesseract + DBNet detection fusion helpers.

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_STD = [0.229, 0.224, 0.225];
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

function align32(n) {
  return Math.max(32, Math.round(n / 32) * 32);
}

/**
 * Resize RGBA image to 32-aligned dimensions (longest side <= maxSide) and
 * encode as PaddleOCR DBNet NCHW float32 tensor with ImageNet normalization.
 */
export function prepareDbNetInput(rgba, width, height, maxSide = 960) {
  const srcW = Math.max(1, Math.floor(Number(width) || 0));
  const srcH = Math.max(1, Math.floor(Number(height) || 0));
  const limit = Math.max(64, Math.floor(Number(maxSide) || 960));
  const ratio = Math.max(srcW, srcH) > limit ? limit / Math.max(srcW, srcH) : 1;

  const dstW = align32(srcW * ratio);
  const dstH = align32(srcH * ratio);
  const plane = dstW * dstH;
  const tensor = new Float32Array(plane * 3);

  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = clamp(Math.floor(sy), 0, srcH - 1);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = clamp(sy - y0, 0, 1);
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;

    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = clamp(Math.floor(sx), 0, srcW - 1);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = clamp(sx - x0, 0, 1);

      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const dstIdx = dstRow + x;

      for (let c = 0; c < 3; c++) {
        const top = rgba[i00 + c] + (rgba[i10 + c] - rgba[i00 + c]) * fx;
        const bot = rgba[i01 + c] + (rgba[i11 + c] - rgba[i01 + c]) * fx;
        const v = (top + (bot - top) * fy) / 255;
        tensor[c * plane + dstIdx] = (v - IMAGENET_MEAN[c]) / IMAGENET_STD[c];
      }
    }
  }

  return { tensor, width: dstW, height: dstH };
}

function boxArea(b) {
  return Math.max(0, b.w) * Math.max(0, b.h);
}

function boxIntersection(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

export function boxIoU(a, b) {
  const inter = boxIntersection(a, b);
  if (inter <= 0) return 0;
  const union = boxArea(a) + boxArea(b) - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Extract normalized text bounding boxes from a DBNet probability map.
 * Uses 8-connected component labeling + mean-score filtering + DBNet unclip
 * box expansion + score-ordered NMS.
 */
export function extractDbNetBoxes(probMap, mapW, mapH, opts = {}) {
  const w = Math.max(0, Math.floor(Number(mapW) || 0));
  const h = Math.max(0, Math.floor(Number(mapH) || 0));
  const total = w * h;
  if (!total || !probMap || probMap.length < total) return [];

  const thresh = Number.isFinite(opts.thresh) ? opts.thresh : 0.3;
  const boxThresh = Number.isFinite(opts.boxThresh) ? opts.boxThresh : 0.55;
  const unclipRatio = Number.isFinite(opts.unclipRatio)
    ? opts.unclipRatio
    : 1.5;
  const minArea = Number.isFinite(opts.minArea) ? opts.minArea : 12;
  const minSide = Number.isFinite(opts.minSide) ? opts.minSide : 3;
  const nmsIoU = Number.isFinite(opts.nmsIoU) ? opts.nmsIoU : 0.45;
  const maxBoxes = Number.isFinite(opts.maxBoxes) ? opts.maxBoxes : 120;

  // Detect whether model output is already probability [0, 1] or raw logits.
  let minVal = Infinity;
  let maxVal = -Infinity;
  const step = Math.max(1, Math.floor(total / 2048));
  for (let i = 0; i < total; i += step) {
    const v = probMap[i];
    if (!Number.isFinite(v)) continue;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }
  const useSigmoid = minVal < -0.15 || maxVal > 1.15;

  const prob = new Float32Array(total);
  const active = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const raw = Number.isFinite(probMap[i]) ? probMap[i] : 0;
    const p = useSigmoid ? sigmoid(raw) : raw;
    prob[i] = p;
    if (p >= thresh) active[i] = 1;
  }

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const candidates = [];

  for (let start = 0; start < total; start++) {
    if (!active[start] || visited[start]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let minX = w;
    let minY = h;
    let maxX = 0;
    let maxY = 0;
    let count = 0;
    let scoreSum = 0;

    while (head < tail) {
      const p = queue[head++];
      const x = p % w;
      const y = (p - x) / w;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      count++;
      scoreSum += prob[p];

      const yStart = Math.max(0, y - 1);
      const yEnd = Math.min(h - 1, y + 1);
      const xStart = Math.max(0, x - 1);
      const xEnd = Math.min(w - 1, x + 1);
      for (let ny = yStart; ny <= yEnd; ny++) {
        const rowOff = ny * w;
        for (let nx = xStart; nx <= xEnd; nx++) {
          const q = rowOff + nx;
          if (!visited[q] && active[q]) {
            visited[q] = 1;
            queue[tail++] = q;
          }
        }
      }
    }

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    if (count < minArea || bw < minSide || bh < minSide) continue;
    const score = scoreSum / count;
    if (score < boxThresh) continue;

    // DBNet unclip expansion: shrink kernel is expanded proportionally to
    // area / perimeter = (bw * bh) / (2 * (bw + bh)).
    const area = bw * bh;
    const perimeter = 2 * (bw + bh);
    const unclip =
      unclipRatio > 1
        ? Math.min(
            Math.max(bw, bh) * 0.45,
            ((area * (unclipRatio - 1)) / Math.max(1, perimeter)) * 1.15,
          )
        : 0;

    const ex0 = clamp(minX - unclip, 0, w - 1);
    const ey0 = clamp(minY - unclip, 0, h - 1);
    const ex1 = clamp(maxX + 1 + unclip, ex0 + 1, w);
    const ey1 = clamp(maxY + 1 + unclip, ey0 + 1, h);

    candidates.push({
      x: ex0 / w,
      y: ey0 / h,
      w: (ex1 - ex0) / w,
      h: (ey1 - ey0) / h,
      score,
    });
  }

  // Score-ordered NMS to remove overlapping fragments.
  candidates.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const box of candidates) {
    let suppressed = false;
    for (const prev of kept) {
      if (boxIoU(box, prev) >= nmsIoU) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) {
      kept.push(box);
      if (kept.length >= maxBoxes) break;
    }
  }

  kept.sort((a, b) => a.y - b.y || a.x - b.x);
  return kept;
}

/**
 * Merge Tesseract text rows (carrying recognized text labels for whitelist
 * matching) with DBNet detected text boxes (catching tilted/artistic/inverted
 * text that Tesseract missed). Deduplicates via IoU and coverage ratio.
 */
export function mergeTextDetections(
  tesseractRows = [],
  dbnetBoxes = [],
  opts = {},
) {
  const iouThresh = Number.isFinite(opts.iouThresh) ? opts.iouThresh : 0.3;
  const coverThresh = Number.isFinite(opts.coverThresh)
    ? opts.coverThresh
    : 0.55;
  const merged = Array.isArray(tesseractRows) ? [...tesseractRows] : [];
  if (!Array.isArray(dbnetBoxes) || !dbnetBoxes.length) return merged;

  for (const box of dbnetBoxes) {
    if (!box || !(box.w > 0 && box.h > 0)) continue;
    const area = boxArea(box);
    let covered = false;
    for (const existing of merged) {
      const inter = boxIntersection(box, existing);
      if (inter <= 0) continue;
      const iou = boxIoU(box, existing);
      if (iou >= iouThresh || (area > 0 && inter / area >= coverThresh)) {
        covered = true;
        break;
      }
    }
    if (!covered) {
      merged.push({
        label: "[DBNet 文字]",
        rotation: 0,
        x: clamp(box.x, 0, 1),
        y: clamp(box.y, 0, 1),
        w: clamp(box.w, 0, 1 - clamp(box.x, 0, 1)),
        h: clamp(box.h, 0, 1 - clamp(box.y, 0, 1)),
        enabled: false,
        text: "",
        ink: "#20283a",
        paper: "#ffffff",
        auto: true,
        detector: "dbnet",
        score: box.score,
      });
    }
  }
  return merged;
}
