// Compute bounds on the composited alpha, retaining disconnected parts.
export function alphaBounds(data, width, height) {
  let left = width,
    right = -1,
    top = height,
    bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[4 * (y * width + x) + 3] < 16) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
    }
  }
  if (right < 0) throw Error("未找到可见主体，请调整抠图设置");
  return [left, top, right - left + 1, bottom - top + 1];
}
