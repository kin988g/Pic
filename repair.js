// Fill an OCR region from opposing margins, ignoring the old glyphs inside.
// Only accept smooth opaque borders. A 3-sample median suppresses isolated dust.
function edge(ctx, x, y, w, h) {
  const line = ctx.getImageData(x, y, w, h).data;
  const filtered = line.slice();
  for (let i = 0; i < line.length; i += 4) {
    if (line[i + 3] !== 255) return null;
    for (let c = i; c < i + 3; c++) {
      if (i > 0 && i + 4 < line.length) {
        const a = line[c - 4],
          b = line[c],
          d = line[c + 4];
        filtered[c] = a + b + d - Math.min(a, b, d) - Math.max(a, b, d);
      }
      if (i && Math.abs(filtered[c] - filtered[c - 4]) > 24) return null;
    }
  }
  return filtered;
}

export function repairGradient(ctx, x, y, w, h, imgW, imgH = imgW) {
  const vertical = y > 0 && y + h < imgH;
  const horizontal = x > 0 && x + w < imgW;
  if (!vertical && !horizontal) return false;
  const top = vertical && edge(ctx, x, y - 1, w, 1);
  const bottom = vertical && edge(ctx, x, y + h, w, 1);
  const left = horizontal && edge(ctx, x - 1, y, 1, h);
  const right = horizontal && edge(ctx, x + w, y, 1, h);
  if ((vertical && !(top && bottom)) || (horizontal && !(left && right)))
    return false;
  const patch = ctx.createImageData(w, h);
  for (let j = 0, p = 0; j < h; j++) {
    const v = (j + 1) / (h + 1),
      dy = Math.min(j + 1, h - j);
    for (let i = 0; i < w; i++) {
      const u = (i + 1) / (w + 1),
        dx = Math.min(i + 1, w - i);
      // Blend toward the nearer edge; either axis reproduces planar gradients.
      const weight = !horizontal
        ? 1
        : !vertical
          ? 0
          : (dx * dx) / (dx * dx + dy * dy);
      for (let c = 0; c < 3; c++) {
        const a = 4 * i + c,
          b = 4 * j + c;
        const col = vertical ? top[a] * (1 - v) + bottom[a] * v : 0;
        const row = horizontal ? left[b] * (1 - u) + right[b] * u : 0;
        patch.data[p++] = col * weight + row * (1 - weight);
      }
      patch.data[p++] = 255;
    }
  }
  ctx.putImageData(patch, x, y);
  return true;
}
