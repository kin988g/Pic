// Edges and centre take priority within four screen pixels. Alt bypasses snapping.
export function snap(center, size, viewport, bypass) {
  if (bypass) return center;
  const targets = [0.5, size / 2, 1 - size / 2].filter((n) => n >= 0 && n <= 1);
  return (
    targets
      .sort((a, b) => Math.abs(a - center) - Math.abs(b - center))
      .find((n) => Math.abs(n - center) * viewport <= 4) ?? center
  );
}

// Break at word boundaries when possible. Long SKUs and CJK sequences may
// need internal breaks. Text width is measured in the output font.
function linesFor(ctx, text, width) {
  const lines = [];
  for (const para of text.split(/\r?\n/)) {
    let line = "";
    for (const token of para.match(/[\p{Script=Latin}\d_-]+|./gu) || []) {
      if (ctx.measureText(line + token).width <= width) {
        line += token;
        continue;
      }
      if (line.trim()) lines.push(line.trimEnd());
      line = "";
      for (const char of token.trimStart()) {
        if (line && ctx.measureText(line + char).width > width) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

export function fitText(ctx, text, font, width, height, weight = "bold") {
  const family =
    weight === "bold" ? "sans-serif" : '"Segoe UI", system-ui, sans-serif';
  function layout(size) {
    ctx.font = weight + " " + size + "px " + family;
    const lines = linesFor(ctx, text, width);
    return {
      size,
      lines,
      height: lines.length * size * 1.2,
      width: lines.reduce(
        (n, line) => Math.max(n, ctx.measureText(line).width),
        0,
      ),
    };
  }
  let result = layout(font);
  if (result.height > height || result.width > width) {
    let low = 1,
      high = font;
    for (let i = 0; i < 9; i++) {
      const mid = (low + high) / 2,
        attempt = layout(mid);
      if (attempt.height > height || attempt.width > width) high = mid;
      else low = mid;
    }
    result = layout(low);
  }
  return result;
}
export function drawLines(ctx, layout, x, y, width, align = "center") {
  ctx.textAlign = align;
  ctx.textBaseline = "middle";
  layout.lines.forEach((str, i) =>
    ctx.fillText(
      str,
      x,
      y + (i - (layout.lines.length - 1) / 2) * layout.size * 1.2,
      width,
    ),
  );
}

// Compute a collision-free subject box below upper-region content (header/table/bars).
// Never enlarges beyond scaleFrac; shrinks and vertically centers into [topBound, bottomBound]
// while applying the user's drag offset.
export function computeSafeSubjectBox(
  canvasSize,
  subjectW,
  subjectH,
  scaleFrac,
  offset,
  occupiedBottom,
  marginBottom = 0.05,
) {
  const s = Math.max(1, Number(canvasSize) || 1);
  const sw = Math.max(1, Number(subjectW) || 1);
  const sh = Math.max(1, Number(subjectH) || 1);
  const frac = Number.isFinite(scaleFrac) && scaleFrac > 0 ? scaleFrac : 0.9;
  const [rawDx = 0, rawDy = 0] = Array.isArray(offset) ? offset : [0, 0];
  const dx = Number.isFinite(rawDx) ? rawDx : 0;
  const dy = Number.isFinite(rawDy) ? rawDy : 0;

  const baseZoom = (s * frac) / Math.max(sw, sh);
  if (!Number.isFinite(occupiedBottom) || occupiedBottom <= 0) {
    const width = sw * baseZoom;
    const height = sh * baseZoom;
    return {
      x: (s - width) / 2 + dx * s,
      y: (s - height) / 2 + dy * s,
      width,
      height,
      topBound: 0,
      bottomBound: s,
      fitted: false,
    };
  }

  const gap = s * 0.032;
  const mb = Number.isFinite(marginBottom)
    ? Math.max(0, Math.min(0.4, marginBottom))
    : 0.05;
  const topBound = Math.min(s - 1, occupiedBottom + gap);
  const bottomBound = Math.max(topBound + 1, s * (1 - mb));
  const availH = Math.max(1, bottomBound - topBound);

  const zoom = Math.min(baseZoom, availH / sh);
  const width = sw * zoom;
  const height = sh * zoom;
  const x = (s - width) / 2 + dx * s;
  const y = topBound + (availH - height) / 2 + dy * s;

  return {
    x,
    y,
    width,
    height,
    topBound,
    bottomBound,
    fitted: true,
  };
}
