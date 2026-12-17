import { fitText } from "./layout.js";
import { parseTableRows } from "./layers.js";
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
  function text(label, template, font, limit, maxHeight, weight) {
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
      if (maxHeight) {
        const fitted = fitText(ctx, value, font, limit, maxHeight, weight);
        if (fitted.size < font * 0.95)
          warnings.add(label + "较长，字号已自动缩小");
        if (fitted.height > maxHeight + 0.5 || fitted.width > limit + 0.5)
          warnings.add(label + "超出排版范围，请缩短文案");
        return;
      }
      ctx.font = font;
      if (ctx.measureText(value).width > limit + 0.5)
        warnings.add(label + "过长，文字将被横向压缩");
    } finally {
      ctx.restore();
    }
  }
  text("文件名", d.pattern);
  if (d.seo?.manifest) text("ALT", d.seo.alt);
  if (!d.pattern || !expand(d.pattern).trim())
    warnings.add("文件名为空，将自动命名");
  if (enabled("subject")) bounds("商品图片", boxes.subject);
  if (enabled("logo")) bounds("Logo", boxes.logo);
  if (enabled("text")) {
    bounds("主文字", boxes.text);
    text("主文字", d.title, (width * d.font) / 100, width * 0.94, height * 0.2);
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
          width * layer.font,
          width * (layer.width ?? 0.9),
          height * 0.5,
          layer.weight,
        );
      else if (layer.type === "table") {
        const rawRows =
          typeof layer.rows === "string"
            ? layer.rows
            : Array.isArray(layer.rows)
              ? layer.rows
                  .map((r) =>
                    typeof r === "string"
                      ? r
                      : Array.isArray(r)
                        ? r.join(" | ")
                        : `${r?.key ?? r?.label ?? ""} | ${r?.value ?? r?.val ?? ""}`,
                  )
                  .join("\n")
              : "";
        const hideEmpty = layer.hideEmpty !== false;
        for (const [, key] of rawRows.matchAll(/\{([^{}]+)\}/g)) {
          if (key === "序号") continue;
          if (!Object.hasOwn(p.data, key))
            warnings.add(label + "缺少 Excel 字段「" + key + "」");
          else if (!hideEmpty && !String(p.data[key] ?? "").trim())
            warnings.add(label + "字段「" + key + "」为空");
        }
        if (
          hideEmpty &&
          rawRows.trim() &&
          !parseTableRows(layer.rows, expand, true).length
        )
          warnings.add(label + "所有参数行为空，已全部隐藏");
      }
    });
  if (enabled("ocr"))
    d.ocr?.forEach((row, index) => {
      if (!row.enabled || !row.text) return;
      // OCR masks extend by a small margin and are clipped to the canvas.
      const sideways = row.rotation === 90 || row.rotation === 270;
      const pad = Math.max(
        2,
        Math.round(width * (sideways ? row.w : row.h) * 0.1),
      );
      const extent = (at, len) =>
        Math.min(width, Math.round((at + len) * width) + pad) -
        Math.max(0, Math.floor(at * width) - pad);
      text(
        "替换文字 " + (index + 1),
        row.text,
        "600 " +
          Math.max(
            1,
            (sideways ? extent(row.x, row.w) : extent(row.y, row.h)) * 0.88,
          ) +
          "px sans-serif",
        sideways ? extent(row.y, row.h) : extent(row.x, row.w),
      );
    });
  return [...warnings];
}
