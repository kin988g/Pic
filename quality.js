// Inspect the same output geometry and expanded values used by the renderer.
// Warnings are advisory: clipping, for example, may be an intentional crop.
export function inspect({ p, d, boxes = {}, canvas, expand }) {
  const warnings = new Set();
  const enabled = (id) => !d.workflow || d.workflow.includes(id);
  const { width, height } = canvas;
  const ctx = canvas.getContext?.("2d");
  function bounds(label, rect) {
    if (!rect) return;
    const [x, y, w, h] = rect;
    if (x < -0.5 || y < -0.5 || x + w > width + 0.5 || y + h > height + 0.5)
      warnings.add(label + "超出画布，可能被裁切");
  }
  function text(label, template, font, limit) {
    if (!template) return;
    for (const [, key] of template.matchAll(/\{([^{}]+)\}/g)) {
      if (key === "序号") continue;
      if (!Object.hasOwn(p.data, key))
        warnings.add(label + "缺少 Excel 字段「" + key + "」");
      else if (!String(p.data[key] ?? "").trim())
        warnings.add(label + "字段「" + key + "」为空");
    }
    const value = expand(template);
    if (!ctx || !font || !limit || !value) return;
    ctx.save();
    try {
      ctx.font = font;
      if (ctx.measureText(value).width > limit + 0.5)
        warnings.add(label + "过长，文字将被横向压缩");
    } finally {
      ctx.restore();
    }
  }
  text("文件名", d.pattern);
  if (!d.pattern || !expand(d.pattern).trim())
    warnings.add("文件名为空，将自动命名");
  if (enabled("subject")) bounds("商品图片", boxes.subject);
  if (enabled("logo")) bounds("Logo", boxes.logo);
  if (enabled("text")) {
    bounds("主文字", boxes.text);
    text(
      "主文字",
      d.title,
      "bold " + (width * d.font) / 100 + "px sans-serif",
      width * 0.94,
    );
  }
  if (enabled("layers"))
    d.layers?.forEach((layer, index) => {
      if (layer.visible === false || layer.opacity === 0) return;
      const label = "图层 " + (index + 1);
      const box = boxes["extra" + index];
      bounds(label, box);
      if (layer.type === "text")
        text(
          label,
          layer.text,
          "bold " + width * layer.font + "px sans-serif",
          box?.[2] ?? width * layer.width,
        );
    });
  if (enabled("ocr"))
    d.ocr?.forEach((row, index) => {
      if (!row.enabled || !row.text) return;
      // OCR masks extend by a small margin and are clipped to the canvas.
      const pad = Math.max(2, Math.round(width * row.h * 0.1));
      const extent = (at, len) =>
        Math.min(width, Math.round((at + len) * width) + pad) -
        Math.max(0, Math.floor(at * width) - pad);
      text(
        "替换文字 " + (index + 1),
        row.text,
        "600 " + Math.max(1, extent(row.y, row.h) * 0.88) + "px sans-serif",
        extent(row.x, row.w),
      );
    });
  return [...warnings];
}
