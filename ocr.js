async function recognize(canvas) {
  const { createWorker, PSM } = await import("tesseract.js");
  const path = import.meta.env.BASE_URL + "pic-ocr-assets";
  const worker = await createWorker("eng+chi_sim", 1, {
    workerPath: path + "/worker.min.js",
    workerBlobURL: false,
    corePath: path + "/tesseract-core-lstm.wasm.js",
    langPath: path,
    cacheMethod: "none",
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
    const { data } = await worker.recognize(canvas, {}, { blocks: true });
    const rows = [];
    for (const block of data.blocks || [])
      for (const para of block.paragraphs)
        for (const line of para.lines) {
          const { x0, x1, y0, y1 } = line.bbox;
          if (!line.text.trim() || x1 <= x0 || y1 <= y0) continue;
          rows.push({
            label: line.text.trim(),
            x: x0 / canvas.width,
            y: y0 / canvas.height,
            w: (x1 - x0) / canvas.width,
            h: (y1 - y0) / canvas.height,
            enabled: false,
            text: "",
            ink: "#20283a",
            paper: "#ffffff",
            auto: true,
          });
        }
    return rows;
  } finally {
    await worker.terminate();
  }
}

// Sample the top and bottom margins independently for each product image.
// A median reduces the influence of isolated stray marks on solid backgrounds.
function sample(ctx, x, y, w, h, s) {
  let channels = [[], [], []];
  for (const edge of [y, y + h]) {
    const line = ctx.getImageData(x, Math.min(s - 1, edge), w, 1).data;
    for (let i = 0; i < line.length; i += 4)
      channels.forEach((c, j) => c.push(line[i + j]));
  }
  return (
    "rgb(" + channels.map((c) => c.sort((a, b) => a - b)[w]).join(",") + ")"
  );
}
export function drawOCR(ctx, s, settings, expand) {
  if (!Array.isArray(settings)) return;
  for (const row of settings) {
    if (!row.enabled) continue;
    const pad = Math.max(2, Math.round(s * row.h * 0.1));
    const x = Math.max(0, Math.floor(row.x * s) - pad),
      y = Math.max(0, Math.floor(row.y * s) - pad);
    const w = Math.min(s, Math.round((row.x + row.w) * s) + pad) - x,
      h = Math.min(s, Math.round((row.y + row.h) * s) + pad) - y;
    if (!(w > 0 && h > 0)) continue;
    ctx.save();
    ctx.fillStyle = row.auto ? sample(ctx, x, y, w, h, s) : row.paper;
    ctx.fillRect(x, y, w, h);
    if (row.text) {
      ctx.fillStyle = row.ink;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.font = "600 " + Math.max(1, h * 0.88) + "px sans-serif";
      ctx.fillText(expand(row.text), x + w / 2, y + h / 2, w);
    }
    ctx.restore();
  }
}
export function setupOCR(container, getCanvas, refresh) {
  container.innerHTML = `<strong>原图文字替换</strong>
  <button type="button">识别当前图片的中英文</button>
  <small>勾选要覆盖的文字行。批量时按相同位置覆盖，适用于版式一致、底色均匀的图片。请先预览。</small>
  <div aria-live="polite" hidden></div><div hidden></div>`;
  const [, scan, , status, list] = container.children;
  let rows = [],
    generation = 0;
  function show() {
    list.replaceChildren();
    list.hidden = !rows.length;
    rows.forEach((row) => {
      const panel = document.createElement("div");
      panel.style.cssText =
        "display:grid;gap:8px;margin-bottom:10px;min-width:0";
      panel.innerHTML = `<label style="white-space:normal;overflow-wrap:anywhere"><input type="checkbox" data-key="enabled"><span></span></label>
      <input data-key="text" placeholder="留空擦除，或输入 {SKU} 等">
      <label><input type="checkbox" data-key="auto">自动取色
      <input type="color" data-key="paper" aria-label="覆盖底色">字色<input type="color" data-key="ink" aria-label="替换字色"></label>`;
      panel.querySelector("span").textContent = row.label;
      const paper = panel.querySelector("[data-key=paper]");
      paper.disabled = row.auto;
      for (const input of panel.querySelectorAll("input")) {
        const key = input.dataset.key,
          attr = input.type === "checkbox" ? "checked" : "value";
        input[attr] = row[key];
        input.oninput = (e) => {
          e.stopPropagation();
          row[key] = input[attr];
          paper.disabled = row.auto;
          refresh();
        };
      }
      list.append(panel);
    });
  }
  scan.onclick = async () => {
    if (
      rows.some((r) => r.enabled) &&
      !confirm("重新识别将替换已选文字区域，继续吗？")
    )
      return;
    const run = ++generation;
    scan.disabled = true;
    status.hidden = false;
    status.textContent = "正在本地识别…";
    try {
      const found = await recognize(await getCanvas());
      if (run !== generation) return;
      if (!found.length) {
        status.textContent = "未识别到文字，已保留原设置。";
        return;
      }
      rows = normalizeOCR(found);
      status.textContent = "识别到 " + rows.length + " 行";
      show();
      refresh();
    } catch (err) {
      if (run === generation)
        status.textContent = "识别失败，请检查图片和本地语言包。";
      console.error(err);
    } finally {
      scan.disabled = false;
    }
  };
  return {
    get: () => structuredClone(rows),
    set(value) {
      generation++;
      status.hidden = true;
      rows = normalizeOCR(value);
      show();
    },
  };
}
export function normalizeOCR(value) {
  const validColor = (v, fallback) =>
    typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  const text = (v) => (typeof v === "string" ? v.slice(0, 1000) : "");
  return Array.isArray(value)
    ? value
        .filter(
          (row) =>
            row &&
            [row.x, row.y, row.w, row.h].every(
              (a) => Number.isFinite(a) && a >= 0 && a <= 1,
            ) &&
            row.w > 0 &&
            row.h > 0 &&
            row.x + row.w <= 1.000001 &&
            row.y + row.h <= 1.000001,
        )
        .slice(0, 200)
        .map(
          ({
            x,
            y,
            w,
            h,
            enabled,
            label,
            text: replacement,
            ink,
            paper,
            auto,
          }) => ({
            x,
            y,
            w,
            h,
            enabled: enabled === true,
            label: text(label),
            text: text(replacement),
            ink: validColor(ink, "#20283a"),
            paper: validColor(paper, "#ffffff"),
            auto: auto !== false,
          }),
        )
    : [];
}
