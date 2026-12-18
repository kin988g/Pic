// Color-guided refinement for the uncertain band of an upsampled matte.
// Estimate local FG and BG colors from confident neighbors. Only move alpha
// when this pixel plausibly lies on the segment between those two colors.
export function refineEdges({ rgba, matte, width, height, rx, ry }) {
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const a = matte[i + 3];
      if (a < 8 || a > 247 || rgba[i + 3] !== 255) continue;
      let fr = 0,
        fg = 0,
        fb = 0,
        fn = 0,
        br = 0,
        bg = 0,
        bb = 0,
        bn = 0;
      for (let dy = -ry; dy <= ry; dy += ry) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -rx; dx <= rx; dx += rx) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = (yy * width + xx) * 4;
          if (rgba[j + 3] !== 255) continue;
          if (matte[j + 3] >= 248) {
            fr += rgba[j];
            fg += rgba[j + 1];
            fb += rgba[j + 2];
            fn++;
          } else if (matte[j + 3] <= 7) {
            br += rgba[j];
            bg += rgba[j + 1];
            bb += rgba[j + 2];
            bn++;
          }
        }
      }
      if (fn < 2 || bn < 2) continue;
      br /= bn;
      bg /= bn;
      bb /= bn;
      const dr = fr / fn - br,
        dg = fg / fn - bg,
        db = fb / fn - bb;
      const contrast = dr * dr + dg * dg + db * db;
      if (contrast < 48 * 48) continue;
      const r = rgba[i] - br,
        g = rgba[i + 1] - bg,
        b = rgba[i + 2] - bb;
      const t = Math.max(0, Math.min(1, (dr * r + dg * g + db * b) / contrast));
      const residual =
        (r - t * dr) ** 2 + (g - t * dg) ** 2 + (b - t * db) ** 2;
      const weight =
        0.88 *
        Math.max(0, 1 - residual / (32 * 32)) *
        Math.min(1, (contrast - 48 * 48) / 10000);
      // Keep the confident bands immutable, including for subsequent reads.
      matte[i + 3] = Math.min(247, Math.max(8, a + weight * (255 * t - a)));
    }
  }
  return matte;
}

function dilateBinaryMask(mask, width, height, radius) {
  const horiz = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = 0;
    const initEnd = Math.min(width - 1, radius);
    for (let x = 0; x <= initEnd; x++) count += mask[row + x];
    for (let x = 0; x < width; x++) {
      horiz[row + x] = count > 0 ? 1 : 0;
      const outX = x - radius;
      if (outX >= 0) count -= mask[row + outX];
      const inX = x + radius + 1;
      if (inX < width) count += mask[row + inX];
    }
  }
  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let count = 0;
    const initEnd = Math.min(height - 1, radius);
    for (let y = 0; y <= initEnd; y++) count += horiz[y * width + x];
    for (let y = 0; y < height; y++) {
      out[y * width + x] = count > 0 ? 1 : 0;
      const outY = y - radius;
      if (outY >= 0) count -= horiz[outY * width + x];
      const inY = y + radius + 1;
      if (inY < height) count += horiz[inY * width + x];
    }
  }
  return out;
}

// Post-process neural matte alpha (e.g. BEN2/BiRefNet/IS-Net) to suppress:
//   1. Tiny isolated Swin-window corner/border noise spikes (breaking #FFFFFF)
//   2. Interior high-contrast silkscreen alpha dips (e.g. white logo on dark body)
// while keeping outer AA edges, real interior holes, real edge-touching products,
// and large semi-transparent regions completely intact.
export function sanitizeCutoutAlpha(alpha, width, height) {
  if (!alpha || width < 16 || height < 16) return alpha;
  const total = width * height;
  if (alpha.length < total) return alpha;

  // 1. Clamp ultra-faint residual haze to 0
  for (let i = 0; i < total; i++) {
    if (alpha[i] <= 4) alpha[i] = 0;
  }

  // 2. Remove tiny isolated border-touching artifacts via capped DFS
  const maxIslandArea = Math.max(64, Math.floor(0.0004 * total));
  const tinySolidArea = Math.max(48, Math.floor(0.00012 * total));
  const b = Math.min(4, Math.floor(width / 4), Math.floor(height / 4));
  const visited = new Uint8Array(total);
  const stack = [];
  const comp = [];

  for (let y = 0; y < height; y++) {
    const onYBorder = y < b || y >= height - b;
    for (let x = 0; x < width; x++) {
      if (!onYBorder && x >= b && x < width - b) {
        x = width - b - 1;
        continue;
      }
      const start = y * width + x;
      if (visited[start] || alpha[start] < 5) continue;

      stack.length = 0;
      comp.length = 0;
      stack.push(start);
      visited[start] = 1;
      let maxA = 0;
      let exceeded = false;

      while (stack.length > 0) {
        const idx = stack.pop();
        const aVal = alpha[idx];
        if (aVal > maxA) maxA = aVal;
        comp.push(idx);
        if (comp.length > maxIslandArea) {
          exceeded = true;
          break;
        }
        const cy = Math.floor(idx / width);
        const cx = idx - cy * width;
        if (cy > 0) {
          const n = idx - width;
          if (!visited[n] && alpha[n] >= 5) {
            visited[n] = 1;
            stack.push(n);
          }
        }
        if (cy + 1 < height) {
          const n = idx + width;
          if (!visited[n] && alpha[n] >= 5) {
            visited[n] = 1;
            stack.push(n);
          }
        }
        if (cx > 0) {
          const n = idx - 1;
          if (!visited[n] && alpha[n] >= 5) {
            visited[n] = 1;
            stack.push(n);
          }
        }
        if (cx + 1 < width) {
          const n = idx + 1;
          if (!visited[n] && alpha[n] >= 5) {
            visited[n] = 1;
            stack.push(n);
          }
        }
      }
      if (!exceeded && (maxA < 220 || comp.length < tinySolidArea)) {
        for (let k = 0; k < comp.length; k++) alpha[comp[k]] = 0;
      }
    }
  }

  // 3. Seal interior silkscreen alpha dips while keeping the full 0-6px outer
  //    AA/defringe band, true holes, and large semi-transparent areas untouched
  const voidMask = new Uint8Array(total);
  const solidMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (alpha[i] < 115) voidMask[i] = 1;
    if (alpha[i] >= 245) solidMask[i] = 1;
  }
  const nearVoid = dilateBinaryMask(voidMask, width, height, 6);
  const nearSolid = dilateBinaryMask(solidMask, width, height, 10);
  for (let i = 0; i < total; i++) {
    if (!nearVoid[i] && nearSolid[i] && alpha[i] >= 145 && alpha[i] < 255) {
      alpha[i] = 255;
    }
  }
  return alpha;
}
