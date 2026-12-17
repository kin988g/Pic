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
