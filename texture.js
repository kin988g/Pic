// Search parallel to the short dimension of the OCR line. Compare two rings
// outside the erased pixels; source and target never overlap, even at the halo.
export function repairTexture(ctx, x, y, w, h, size, regions) {
  const r = 2;
  if (Math.min(x, y, size - x - w, size - y - h) < r || w * h > 500000)
    return false;
  const vertical = w >= h;
  const step = vertical ? h : w;
  const reach = step + 48;
  const left = Math.max(0, x - r - (vertical ? 0 : reach));
  const top = Math.max(0, y - r - (vertical ? reach : 0));
  const width = Math.min(size, x + w + r + (vertical ? 0 : reach)) - left;
  const height = Math.min(size, y + h + r + (vertical ? reach : 0)) - top;
  const data = ctx.getImageData(left, top, width, height).data;
  const at = (i, j) => 4 * ((j - top) * width + i - left);
  const ring = [];
  const lo = [255, 255, 255],
    hi = [0, 0, 0],
    mean = [0, 0, 0];
  for (let j = y - r; j < y + h + r; j++)
    for (let i = x - r; i < x + w + r; i++) {
      const k = at(i, j);
      if (data[k + 3] !== 255) return false;
      if (i >= x && i < x + w && j >= y && j < y + h) continue;
      ring.push(k);
      for (let c = 0; c < 3; c++) {
        lo[c] = Math.min(lo[c], data[k + c]);
        hi[c] = Math.max(hi[c], data[k + c]);
        mean[c] += data[k + c];
      }
    }
  // Strong colour discontinuities are more likely part boundaries than grain.
  if (hi.some((v, c) => v - lo[c] > 90)) return false;
  const matches = [];
  for (let distance = step + 2 * r; distance <= reach; distance++)
    for (const sign of [-1, 1]) {
      const i = x + (vertical ? 0 : sign * distance);
      const j = y + (vertical ? sign * distance : 0);
      if (Math.min(i, j, size - i - w, size - j - h) < r) continue;
      if (
        regions.some(
          (b) =>
            b.x * size < i + w + r &&
            (b.x + b.w) * size > i - r &&
            b.y * size < j + h + r &&
            (b.y + b.h) * size > j - r,
        )
      )
        continue;
      const offset = at(i, j) - at(x, y);
      let cost = 0;
      for (const k of ring) {
        if (data[k + offset + 3] !== 255) {
          cost = Infinity;
          break;
        }
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(data[k + offset + c] - data[k + c]);
          cost += d > 28 ? Infinity : d;
        }
        if (cost > ring.length * 3 * 6) break;
      }
      if (cost <= ring.length * 3 * 6) matches.push({ i, j, cost });
    }
  // Guard against borrowing different objects or unrecognised lettering.
  for (const { i, j } of matches.sort((a, b) => a.cost - b.cost).slice(0, 5)) {
    const patch = ctx.getImageData(i, j, w, h);
    const sum = [0, 0, 0];
    let ok = true;
    for (let k = 0; ok && k < patch.data.length; k += 4) {
      if (patch.data[k + 3] !== 255) {
        ok = false;
        break;
      }
      for (let c = 0; c < 3; c++) {
        const v = patch.data[k + c];
        if (v < lo[c] - 6 || v > hi[c] + 6) {
          ok = false;
          break;
        }
        sum[c] += v;
      }
    }
    if (
      !ok ||
      sum.some((v, c) => Math.abs(v / (w * h) - mean[c] / ring.length) > 8)
    )
      continue;
    ctx.putImageData(patch, x, y);
    return true;
  }
  return false;
}
