// Pure ONNX model inspection, 8-pixel alignment padding, and tensor decode
// helpers for local LaMa / MI-GAN inpainting workers.

function clamp255(v) {
  if (!Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

function extractInputMeta(session) {
  const meta = {};
  const raw = session?.inputMetadata;
  if (!raw) return meta;
  if (Array.isArray(raw)) {
    for (let i = 0; i < (session.inputNames || []).length; i++) {
      if (raw[i]) meta[session.inputNames[i]] = raw[i];
    }
  } else if (typeof raw === "object") {
    Object.assign(meta, raw);
  }
  return meta;
}

export function resolveInpaintModelSpec(session) {
  const names = session?.inputNames || [];
  const meta = extractInputMeta(session);

  const maskName =
    names.find((n) => /mask/i.test(n)) || (names.length >= 2 ? names[1] : null);
  const imageName =
    names.find((n) => n !== maskName) || names[0] || "image";

  const imageInfo = meta[imageName] || {};
  const maskInfo = maskName ? meta[maskName] || {} : {};
  const imageType = String(imageInfo.type || "").toLowerCase();
  const maskType = String(maskInfo.type || "").toLowerCase();
  const imageShape = Array.isArray(imageInfo.shape) ? imageInfo.shape : [];

  const isUint8 = imageType === "uint8" || maskType === "uint8";
  const single4ch =
    !maskName &&
    imageShape.length === 4 &&
    (imageShape[1] === 4 || imageShape[3] === 4);

  let fixedHeight = null;
  let fixedWidth = null;
  if (imageShape.length === 4) {
    const h = Number(imageShape[2]);
    const w = Number(imageShape[3]);
    if (Number.isInteger(h) && h >= 64 && h <= 2048) fixedHeight = h;
    if (Number.isInteger(w) && w >= 64 && w <= 2048) fixedWidth = w;
  }

  return {
    imageName,
    maskName,
    outputName: session?.outputNames?.[0] || "output",
    isUint8,
    single4ch,
    // Official MI-GAN uint8 ONNX pipelines expect mask=255 for known, 0 for hole.
    invertMask: isUint8,
    fixedHeight,
    fixedWidth,
  };
}

export function resizeRGBA(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(sy)));
    const y1 = Math.max(0, Math.min(srcH - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sy - y0));
    for (let x = 0; x < dstW; x++) {
      const sx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(sx)));
      const x1 = Math.max(0, Math.min(srcW - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sx - x0));
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const dstIdx = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        out[dstIdx + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return out;
}

export function resizeMask(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8Array(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.max(0, Math.floor(y * scaleY));
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.max(0, Math.floor(x * scaleX));
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((x + 1) * scaleX)));
      let hit = 0;
      for (let sy = sy0; sy < sy1 && !hit; sy++) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          if (src[row + sx]) {
            hit = 1;
            break;
          }
        }
      }
      out[y * dstW + x] = hit;
    }
  }
  return out;
}

// Dynamic-size LaMa / FFC-UNet models downsample 3 times (stride 8).
// Edge-replicate RGBA and zero-pad mask to the next multiple of `align`
// so arbitrary ROI sizes never fail with skip-connection shape mismatch.
export function padRgbaAndMaskToAlign(rgba, mask, width, height, align = 8) {
  const padW = (align - (width % align)) % align;
  const padH = (align - (height % align)) % align;
  const pw = width + padW;
  const ph = height + padH;
  if (padW === 0 && padH === 0) {
    return { rgba, mask, pw, ph };
  }
  const outRgba = new Uint8ClampedArray(pw * ph * 4);
  const outMask = new Uint8Array(pw * ph);
  for (let y = 0; y < ph; y++) {
    const sy = y < height ? y : height - 1;
    const srcRow = sy * width;
    const dstRow = y * pw;
    for (let x = 0; x < pw; x++) {
      const sx = x < width ? x : width - 1;
      const si = (srcRow + sx) * 4;
      const di = (dstRow + x) * 4;
      outRgba[di] = rgba[si];
      outRgba[di + 1] = rgba[si + 1];
      outRgba[di + 2] = rgba[si + 2];
      outRgba[di + 3] = rgba[si + 3];
      outMask[dstRow + x] = x < width && y < height ? mask[srcRow + sx] : 0;
    }
  }
  return { rgba: outRgba, mask: outMask, pw, ph };
}

export function cropRgba(rgba, paddedW, targetW, targetH) {
  if (paddedW === targetW && rgba.length === targetW * targetH * 4) return rgba;
  const out = new Uint8ClampedArray(targetW * targetH * 4);
  for (let y = 0; y < targetH; y++) {
    const srcOff = y * paddedW * 4;
    const dstOff = y * targetW * 4;
    out.set(rgba.subarray(srcOff, srcOff + targetW * 4), dstOff);
  }
  return out;
}

export function decodeInpaintTensor(tensor, width, height) {
  const data = tensor.data;
  const dims = tensor.dims || [];
  const pixels = width * height;
  const out = new Uint8ClampedArray(pixels * 4);

  const isNHWC = dims.length === 4 && dims[3] === 3 && dims[1] !== 3;
  const isUint8 =
    data instanceof Uint8Array || data instanceof Uint8ClampedArray;

  let scale = 1;
  let bias = 0;
  if (!isUint8) {
    let min = Infinity;
    let max = -Infinity;
    const step = Math.max(1, Math.floor(data.length / 4096));
    for (let i = 0; i < data.length; i += step) {
      const v = data[i];
      if (!Number.isFinite(v)) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (max <= 1.5 && min >= -0.25) {
      scale = 255;
      bias = 0;
    } else if (max <= 1.5 && min < -0.25) {
      scale = 127.5;
      bias = 127.5;
    } else {
      scale = 1;
      bias = 0;
    }
  }

  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    if (isNHWC) {
      const s = i * 3;
      out[o] = clamp255(data[s] * scale + bias);
      out[o + 1] = clamp255(data[s + 1] * scale + bias);
      out[o + 2] = clamp255(data[s + 2] * scale + bias);
    } else {
      out[o] = clamp255(data[i] * scale + bias);
      out[o + 1] = clamp255(data[pixels + i] * scale + bias);
      out[o + 2] = clamp255(data[pixels * 2 + i] * scale + bias);
    }
    out[o + 3] = 255;
  }
  return out;
}
