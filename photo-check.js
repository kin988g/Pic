// A small, common grid keeps alpha and source pixels aligned even when the
// model has resized the image. Never compare a trimmed or composited canvas.
export function photoWarnings(original, processed) {
  const w = original.naturalWidth || original.width;
  const h = original.naturalHeight || original.height;
  const scale = Math.min(1, 256 / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  function sample(image) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  }
  return inspectPhoto(
    sample(original),
    canvas.width,
    canvas.height,
    processed && sample(processed),
  );
}

// Discard small specks and shadows. A whole high-contrast region almost
// completely erased is more suspicious than modest changes to a contour.
function missingRegion(mask, alpha, w, h) {
  const queue = new Int32Array(mask.length);
  const min = Math.max(16, mask.length * 0.001);
  let size = 0;
  function add(i) {
    if (mask[i]) {
      mask[i] = 0;
      queue[size++] = i;
    }
  }
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    size = 0;
    add(i);
    let kept = 0;
    for (let j = 0; j < size; j++) {
      const k = queue[j];
      if (alpha[k * 4 + 3] >= 48) kept++;
      if (k % w) add(k - 1);
      if (k % w < w - 1) add(k + 1);
      if (k >= w) add(k - w);
      if (k < (h - 1) * w) add(k + w);
    }
    if (size >= min && kept < size * 0.15) return true;
  }
  return false;
}

function checkMask(src, out, w, h) {
  const n = w * h;
  let visible = 0,
    clear = 0,
    pale = 0,
    border = 0,
    sum = 0;
  for (let i = 0; i < n; i++) {
    const k = 4 * i;
    if (out[k + 3] >= 16) visible++;
    if (i >= w && i < n - w && i % w && i % w !== w - 1) continue;
    border++;
    if (src[k + 3] < 16) clear++;
    const min = Math.min(src[k], src[k + 1], src[k + 2]);
    if (
      src[k + 3] >= 240 &&
      min >= 205 &&
      Math.max(src[k], src[k + 1], src[k + 2]) - min <= 20
    ) {
      sum += min;
      pale++;
    }
  }
  if (!visible) return "抠图后未检测到可见主体，请对照原图";
  if (visible < n * 0.002) return "抠图后主体占比极小，请核对是否漏抠";
  const transparent = clear >= border * 0.97;
  if (!transparent && pale < border * 0.97) return;
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const k = 4 * i;
    if (src[k + 3] < 192) continue;
    if (
      transparent ||
      Math.min(src[k], src[k + 1], src[k + 2]) < sum / pale - 90
    )
      mask[i] = 1;
  }
  if (missingRegion(mask, out, w, h))
    return "抠图移除了独立区域，请对照原图核对配件";
}

export function inspectPhoto(src, w, h, processed) {
  const warnings = [];
  if (processed) {
    const risk = checkMask(src, processed, w, h);
    if (risk) warnings.push(risk);
  }
  // Evaluate the source, not the white export background or the overlaid text.
  // Don't infer focus or exposure from transparent assets or tiny thumbnails.
  const n = w * h;
  if (Math.min(w, h) < 64) return warnings;
  const luma = new Uint8Array(n);
  let black = 0,
    white = 0,
    dark = 0,
    light = 0,
    mid = 0,
    strong = 0,
    mild = 0;
  for (let i = 0; i < n; i++) {
    const k = 4 * i;
    if (src[k + 3] < 250) return warnings;
    const y = (luma[i] =
      (54 * src[k] + 183 * src[k + 1] + 19 * src[k + 2]) >> 8);
    if (y <= 4) black++;
    if (y >= 251) white++;
    if (y < 48) dark++;
    if (y > 207) light++;
    if (y >= 64 && y <= 192) mid++;
    if (i < w || !(i % w)) continue;
    const contrast = Math.max(
      Math.abs(y - luma[i - 1]),
      Math.abs(y - luma[i - w]),
    );
    if (contrast > 26) strong++;
    if (contrast >= 5) mild++;
  }
  // Require both extensive clipping and an almost entirely compressed range.
  if (dark > n * 0.99 && black > n * 0.2)
    warnings.push("原图整体过暗，请检查暗部细节");
  else if (light > n * 0.99 && white > n * 0.2 && white < n * 0.95)
    warnings.push("原图亮部占比过高，请检查曝光");
  else if (
    strong < n * 0.0005 &&
    mild > n * 0.025 &&
    mid > n * 0.1 &&
    light > n * 0.05 &&
    dark > n * 0.05
  )
    warnings.push("原图边缘偏软，请放大检查对焦");
  return warnings;
}
