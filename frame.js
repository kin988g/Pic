// Compute bounds on the composited alpha, retaining disconnected parts while
// ignoring isolated 1px faint cutout dust specks on real photos (>= 32x32).
function hasVisibleNeighbor(data, width, height, x, y) {
  const y0 = Math.max(0, y - 1);
  const y1 = Math.min(height - 1, y + 1);
  const x0 = Math.max(0, x - 1);
  const x1 = Math.min(width - 1, x + 1);
  for (let ny = y0; ny <= y1; ny++) {
    const row = ny * width;
    for (let nx = x0; nx <= x1; nx++) {
      if (nx === x && ny === y) continue;
      if (data[4 * (row + nx) + 3] >= 16) return true;
    }
  }
  return false;
}

export function alphaBounds(data, width, height) {
  const filterSpecks = width >= 32 && height >= 32;
  let left = width,
    right = -1,
    top = height,
    bottom = -1;
  let rawLeft = width,
    rawRight = -1,
    rawTop = height,
    rawBottom = -1;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const a = data[4 * (row + x) + 3];
      if (a < 16) continue;
      if (x < rawLeft) rawLeft = x;
      if (x > rawRight) rawRight = x;
      if (y < rawTop) rawTop = y;
      rawBottom = y;

      if (filterSpecks && a < 48 && !hasVisibleNeighbor(data, width, height, x, y)) {
        continue;
      }
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right >= 0) return [left, top, right - left + 1, bottom - top + 1];
  if (rawRight >= 0) {
    return [rawLeft, rawTop, rawRight - rawLeft + 1, rawBottom - rawTop + 1];
  }
  throw Error("未找到可见主体，请调整抠图设置");
}
