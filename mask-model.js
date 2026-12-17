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
