// Pure tensor encoding/decoding helpers for ONNX super-resolution workers.
// Supports 1x / 2x / 3x / 4x models in NCHW or NHWC layout, with automatic
// 4x -> 2x box-area super-sampling downscale for crisp anti-aliased 2x output
// from lightweight commercial 4x models (e.g. realesr-general-x4v3, 4x_SPAN).

function clamp255(v) {
  if (!Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

// Pad tile dimensions to a multiple of `align` using edge replication so both
// convolutional (Real-ESRGAN / SPAN / ESPCN) and window-attention (Swin2SR)
// models accept arbitrary edge tiles without shape-divisibility errors.
export function rgbaToPaddedNCHW(rgba, width, height, align = 8) {
  const padW = (align - (width % align)) % align;
  const padH = (align - (height % align)) % align;
  const pw = width + padW;
  const ph = height + padH;
  const plane = pw * ph;
  const tensor = new Float32Array(3 * plane);
  const gOff = plane;
  const bOff = plane * 2;
  for (let y = 0; y < ph; y++) {
    const sy = y < height ? y : height - 1;
    const srcRow = sy * width;
    const dstRow = y * pw;
    for (let x = 0; x < pw; x++) {
      const sx = x < width ? x : width - 1;
      const si = (srcRow + sx) * 4;
      const di = dstRow + x;
      tensor[di] = rgba[si] / 255;
      tensor[gOff + di] = rgba[si + 1] / 255;
      tensor[bOff + di] = rgba[si + 2] / 255;
    }
  }
  return { tensor, pw, ph };
}

export function upscaleAlpha(srcRgba, srcW, srcH, outRgba, outW, outH) {
  let opaque = true;
  for (let i = 3; i < srcRgba.length; i += 4) {
    if (srcRgba[i] !== 255) {
      opaque = false;
      break;
    }
  }
  if (opaque) {
    for (let i = 3; i < outRgba.length; i += 4) outRgba[i] = 255;
    return;
  }
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const scaleX = srcW / outW;
  const scaleY = srcH / outH;
  for (let oy = 0; oy < outH; oy++) {
    const sy = (oy + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(maxY, Math.floor(sy)));
    const y1 = Math.min(maxY, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const outRow = oy * outW;
    for (let ox = 0; ox < outW; ox++) {
      const sx = (ox + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(maxX, Math.floor(sx)));
      const x1 = Math.min(maxX, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));
      const a00 = srcRgba[(row0 + x0) * 4 + 3];
      const a10 = srcRgba[(row0 + x1) * 4 + 3];
      const a01 = srcRgba[(row1 + x0) * 4 + 3];
      const a11 = srcRgba[(row1 + x1) * 4 + 3];
      const top = a00 + (a10 - a00) * fx;
      const bot = a01 + (a11 - a01) * fx;
      outRgba[(outRow + ox) * 4 + 3] = Math.round(top + (bot - top) * fy);
    }
  }
}

export function decodeUpscaleTensor(
  outputTensor,
  srcRgba,
  srcW,
  srcH,
  pw,
  ph,
  targetScale = 2,
) {
  const dims = outputTensor?.dims;
  const data = outputTensor?.data;
  if (!dims || dims.length !== 4 || dims[0] !== 1 || !data?.length) {
    throw new Error(
      `不支持的超分模型输出维度 [${dims ? dims.join(",") : "unknown"}]，需要 [1,3,sH,sW]`,
    );
  }

  let isNHWC = false;
  let outPH = 0;
  let outPW = 0;
  if (dims[1] === 3) {
    outPH = dims[2];
    outPW = dims[3];
  } else if (dims[3] === 3) {
    isNHWC = true;
    outPH = dims[1];
    outPW = dims[2];
  } else {
    throw new Error(
      `不支持的超分模型通道布局 [${dims.join(",")}]，需要 3 通道 RGB 输出`,
    );
  }

  const scaleH = outPH / ph;
  const scaleW = outPW / pw;
  if (
    !Number.isInteger(scaleH) ||
    !Number.isInteger(scaleW) ||
    scaleH !== scaleW ||
    scaleH < 1 ||
    scaleH > 4
  ) {
    throw new Error(
      `不支持的模型输出倍率：输入 ${pw}×${ph}，输出 ${outPW}×${outPH}（支持 1×/2×/3×/4× 整数倍率模型）`,
    );
  }
  const modelScale = scaleH;

  // Detect whether model outputs normalized [0, 1] or [0, 255].
  let maxSample = 0;
  const step = Math.max(1, Math.floor(data.length / 4096));
  for (let i = 0; i < data.length; i += step) {
    const v = data[i];
    if (Number.isFinite(v) && v > maxSample) maxSample = v;
  }
  const mul = maxSample > 2.5 ? 1 : 255;

  const outW = srcW * targetScale;
  const outH = srcH * targetScale;
  const outRgba = new Uint8ClampedArray(outW * outH * 4);
  const plane = outPW * outPH;
  const gOff = plane;
  const bOff = plane * 2;

  const readChannel = isNHWC
    ? (x, y, c) => data[(y * outPW + x) * 3 + c]
    : (x, y, c) => data[c * plane + y * outPW + x];

  if (modelScale === targetScale) {
    // Direct 1:1 crop of the unpadded valid region (e.g., 2x -> 2x).
    for (let y = 0; y < outH; y++) {
      const dstRow = y * outW;
      if (isNHWC) {
        const srcRow = y * outPW;
        for (let x = 0; x < outW; x++) {
          const si = (srcRow + x) * 3;
          const di = (dstRow + x) * 4;
          outRgba[di] = clamp255(data[si] * mul);
          outRgba[di + 1] = clamp255(data[si + 1] * mul);
          outRgba[di + 2] = clamp255(data[si + 2] * mul);
        }
      } else {
        const srcRow = y * outPW;
        for (let x = 0; x < outW; x++) {
          const si = srcRow + x;
          const di = (dstRow + x) * 4;
          outRgba[di] = clamp255(data[si] * mul);
          outRgba[di + 1] = clamp255(data[gOff + si] * mul);
          outRgba[di + 2] = clamp255(data[bOff + si] * mul);
        }
      }
    }
  } else if (modelScale === targetScale * 2) {
    // 4x -> 2x Super-Sampling: exact 2x2 area box filter averaging 4 high-res
    // subpixels per output pixel for razor-sharp anti-aliasing & JPEG deblocking.
    const mulQ = mul * 0.25;
    for (let y = 0; y < outH; y++) {
      const sy0 = y * 2;
      const sy1 = sy0 + 1;
      const dstRow = y * outW;
      if (isNHWC) {
        const r0 = sy0 * outPW;
        const r1 = sy1 * outPW;
        for (let x = 0; x < outW; x++) {
          const sx0 = x * 2;
          const sx1 = sx0 + 1;
          const i00 = (r0 + sx0) * 3;
          const i10 = (r0 + sx1) * 3;
          const i01 = (r1 + sx0) * 3;
          const i11 = (r1 + sx1) * 3;
          const di = (dstRow + x) * 4;
          outRgba[di] = clamp255(
            (data[i00] + data[i10] + data[i01] + data[i11]) * mulQ,
          );
          outRgba[di + 1] = clamp255(
            (data[i00 + 1] + data[i10 + 1] + data[i01 + 1] + data[i11 + 1]) *
              mulQ,
          );
          outRgba[di + 2] = clamp255(
            (data[i00 + 2] + data[i10 + 2] + data[i01 + 2] + data[i11 + 2]) *
              mulQ,
          );
        }
      } else {
        const r0 = sy0 * outPW;
        const r1 = sy1 * outPW;
        for (let x = 0; x < outW; x++) {
          const sx0 = x * 2;
          const sx1 = sx0 + 1;
          const i00 = r0 + sx0;
          const i10 = r0 + sx1;
          const i01 = r1 + sx0;
          const i11 = r1 + sx1;
          const di = (dstRow + x) * 4;
          outRgba[di] = clamp255(
            (data[i00] + data[i10] + data[i01] + data[i11]) * mulQ,
          );
          outRgba[di + 1] = clamp255(
            (data[gOff + i00] +
              data[gOff + i10] +
              data[gOff + i01] +
              data[gOff + i11]) *
              mulQ,
          );
          outRgba[di + 2] = clamp255(
            (data[bOff + i00] +
              data[bOff + i10] +
              data[bOff + i01] +
              data[bOff + i11]) *
              mulQ,
          );
        }
      }
    }
  } else {
    // General ratio resampling (e.g., 3x -> 2x or 1x -> 2x) over valid region.
    const rawW = srcW * modelScale;
    const rawH = srcH * modelScale;
    const maxX = rawW - 1;
    const maxY = rawH - 1;
    const ratioX = rawW / outW;
    const ratioY = rawH / outH;
    for (let y = 0; y < outH; y++) {
      const sy = (y + 0.5) * ratioY - 0.5;
      const y0 = Math.max(0, Math.min(maxY, Math.floor(sy)));
      const y1 = Math.min(maxY, y0 + 1);
      const fy = Math.max(0, Math.min(1, sy - y0));
      const dstRow = y * outW;
      for (let x = 0; x < outW; x++) {
        const sx = (x + 0.5) * ratioX - 0.5;
        const x0 = Math.max(0, Math.min(maxX, Math.floor(sx)));
        const x1 = Math.min(maxX, x0 + 1);
        const fx = Math.max(0, Math.min(1, sx - x0));
        const di = (dstRow + x) * 4;
        for (let c = 0; c < 3; c++) {
          const v00 = readChannel(x0, y0, c);
          const v10 = readChannel(x1, y0, c);
          const v01 = readChannel(x0, y1, c);
          const v11 = readChannel(x1, y1, c);
          const top = v00 + (v10 - v00) * fx;
          const bot = v01 + (v11 - v01) * fx;
          outRgba[di + c] = clamp255((top + (bot - top) * fy) * mul);
        }
      }
    }
  }

  upscaleAlpha(srcRgba, srcW, srcH, outRgba, outW, outH);
  return { rgba: outRgba, width: outW, height: outH, modelScale };
}
